import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

const INDEX_FILE = "index.json"
const INDEX_SCHEMA = 2
const MAX_BLOB_BYTES = 16 * 1024 * 1024
const VERSION_KEYS_LIMIT = 20000
const INDEX_FLUSH_DELAY_MS = 1200

function isWebp(buffer) {
  return (
    buffer.length >= 12
    && buffer.subarray(0, 4).toString("ascii") === "RIFF"
    && buffer.subarray(8, 12).toString("ascii") === "WEBP"
  )
}

class MemoryLru {
  constructor(maxBytes) {
    this.maxBytes = maxBytes
    this.bytes = 0
    this.entries = new Map()
  }

  get(key) {
    const entry = this.entries.get(key)
    if (!entry) return null
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.buffer
  }

  put(key, buffer) {
    if (buffer.byteLength > this.maxBytes) return
    const previous = this.entries.get(key)
    if (previous) {
      this.bytes -= previous.bytes
      this.entries.delete(key)
    }
    while (this.bytes + buffer.byteLength > this.maxBytes && this.entries.size > 0) {
      const [oldestKey, oldest] = this.entries.entries().next().value
      this.entries.delete(oldestKey)
      this.bytes -= oldest.bytes
    }
    this.entries.set(key, { buffer, bytes: buffer.byteLength })
    this.bytes += buffer.byteLength
  }

  delete(key) {
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    this.bytes -= entry.bytes
  }

  clear() {
    this.entries.clear()
    this.bytes = 0
  }
}

// 同一内容键的内存 LRU 与磁盘 LRU。磁盘项一经发布便不再修改；
// 索引只是加速启动，丢失或损坏时可以从目录中的缩略图重建。
export async function createThumbnailStore({
  directory,
  memoryMaxBytes,
  diskMaxBytes
}) {
  const rootDir = path.resolve(directory)
  const indexPath = path.join(rootDir, INDEX_FILE)
  const memory = new MemoryLru(memoryMaxBytes)
  const diskEntries = new Map()
  const sourceKeys = new Map()
  const versionKeys = new Map()
  let diskBytes = 0
  let dirty = false
  let mutationVersion = 0
  let flushTimer = null
  let closed = false
  let diskAvailable = true
  let serialTail = Promise.resolve()
  let accessClock = Date.now()

  const blobPath = (key) => path.join(rootDir, `${key}.webp`)

  function nextAccess() {
    accessClock = Math.max(Date.now(), accessClock + 1)
    return accessClock
  }

  function serial(task) {
    const next = serialTail.then(task, task)
    serialTail = next.catch(() => { })
    return next
  }

  async function persistIndex() {
    if (!dirty || !diskAvailable) return
    const snapshotVersion = mutationVersion
    const entries = {}
    for (const [key, entry] of diskEntries) {
      entries[key] = { bytes: entry.bytes, lastAccess: entry.lastAccess }
    }
    const sources = {}
    for (const [source, key] of sourceKeys) {
      if (diskEntries.has(key)) sources[source] = key
    }
    // versionKeys 不随缩略图 LRU 淘汰或移除目录而删除，只受条目上限约束；
    // 只有缩略图真正缓存命中时才直接使用该映射，否则仍会重新计算指纹。
    const versions = [...versionKeys]
    const temp = path.join(rootDir, `.index-${process.pid}-${randomUUID()}.tmp`)
    await fs.promises.writeFile(
      temp,
      JSON.stringify({ schema: INDEX_SCHEMA, entries, sources, versions })
    )
    await fs.promises.rename(temp, indexPath)
    if (snapshotVersion === mutationVersion) dirty = false
  }

  function schedulePersist() {
    dirty = true
    mutationVersion += 1
    if (flushTimer || closed) return
    flushTimer = setTimeout(() => {
      flushTimer = null
      if (closed) return
      serial(() => persistIndex()).catch((error) => {
        console.warn("[thumbs] failed to persist cache index:", error?.message || error)
      })
    }, INDEX_FLUSH_DELAY_MS)
    flushTimer.unref?.()
  }

  async function evictToCapacity(protectedKey = "") {
    if (diskMaxBytes === Infinity) return
    while (diskBytes > diskMaxBytes) {
      let victimKey = ""
      let oldest = Infinity
      for (const [key, entry] of diskEntries) {
        if (key !== protectedKey && entry.lastAccess < oldest) {
          victimKey = key
          oldest = entry.lastAccess
        }
      }
      if (!victimKey) break
      const entry = diskEntries.get(victimKey)
      diskEntries.delete(victimKey)
      diskBytes -= entry.bytes
      for (const [source, key] of sourceKeys) {
        if (key === victimKey) sourceKeys.delete(source)
      }
      dirty = true
      try {
        await fs.promises.unlink(entry.file)
      } catch (error) {
        if (error?.code !== "ENOENT") throw error
      }
    }
  }

  async function initialize() {
    await fs.promises.mkdir(rootDir, { recursive: true })
    let saved = {}
    let savedSources = {}
    let savedVersions = []
    let needsRewrite = false
    try {
      const parsed = JSON.parse(await fs.promises.readFile(indexPath, "utf8"))
      // 接受 schema 1 的旧索引，保留有效的部分并升级。
      if ((parsed?.schema === 1 || parsed?.schema === INDEX_SCHEMA) && parsed.entries) {
        saved = parsed.entries
        if (parsed.sources && typeof parsed.sources === "object") {
          savedSources = parsed.sources
        }
        if (Array.isArray(parsed.versions)) savedVersions = parsed.versions
        needsRewrite = parsed.schema !== INDEX_SCHEMA
      }
    } catch {
      // 首次启动或索引损坏时从内容文件重建。
    }

    const names = await fs.promises.readdir(rootDir)
    const keys = names
      .filter((name) => /^[0-9a-f]{64}\.webp$/.test(name))
      .map((name) => name.slice(0, -5))
    for (const name of names) {
      if (name.startsWith(".") && name.endsWith(".tmp")) {
        await fs.promises.unlink(path.join(rootDir, name)).catch(() => { })
      }
    }

    let cursor = 0
    const workers = Array.from({ length: Math.min(16, keys.length) }, async () => {
      while (cursor < keys.length) {
        const key = keys[cursor]
        cursor += 1
        const file = blobPath(key)
        let stat
        try {
          stat = await fs.promises.stat(file)
        } catch {
          continue
        }
        if (!stat.isFile() || stat.size <= 0) continue
        const remembered = saved[key]
        const lastAccess = Number.isFinite(remembered?.lastAccess) && remembered.lastAccess > 0
          ? remembered.lastAccess
          : stat.mtimeMs
        diskEntries.set(key, { bytes: stat.size, lastAccess, file })
        diskBytes += stat.size
        accessClock = Math.max(accessClock, lastAccess)
      }
    })
    await Promise.all(workers)
    for (const [source, key] of Object.entries(savedSources)) {
      if (typeof source === "string" && diskEntries.has(key)) {
        sourceKeys.set(source, key)
      }
    }
    for (const pair of savedVersions) {
      if (!Array.isArray(pair) || pair.length !== 2) continue
      const [fileKey, key] = pair
      if (typeof fileKey !== "string" || !fileKey) continue
      if (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) continue
      versionKeys.delete(fileKey)
      versionKeys.set(fileKey, key)
    }
    while (versionKeys.size > VERSION_KEYS_LIMIT) {
      versionKeys.delete(versionKeys.keys().next().value)
    }
    await serial(() => evictToCapacity())
    if (dirty || needsRewrite || !fs.existsSync(indexPath)) {
      dirty = true
      await serial(() => persistIndex())
    }
  }

  async function readDisk(key) {
    if (!diskAvailable) return null
    const entry = diskEntries.get(key)
    if (!entry) return null
    let buffer
    try {
      buffer = await fs.promises.readFile(entry.file)
    } catch {
      diskEntries.delete(key)
      diskBytes -= entry.bytes
      for (const [source, sourceKey] of sourceKeys) {
        if (sourceKey === key) sourceKeys.delete(source)
      }
      dirty = true
      schedulePersist()
      return null
    }
    if (!isWebp(buffer)) {
      diskEntries.delete(key)
      diskBytes -= entry.bytes
      for (const [source, sourceKey] of sourceKeys) {
        if (sourceKey === key) sourceKeys.delete(source)
      }
      dirty = true
      await fs.promises.unlink(entry.file).catch(() => { })
      schedulePersist()
      return null
    }
    entry.lastAccess = nextAccess()
    entry.bytes = buffer.byteLength
    schedulePersist()
    return buffer
  }

  async function putDisk(key, buffer) {
    if (
      closed
      || !diskAvailable
      || buffer.byteLength > MAX_BLOB_BYTES
      || buffer.byteLength > diskMaxBytes
    ) {
      return
    }
    const existing = diskEntries.get(key)
    if (existing) {
      existing.lastAccess = nextAccess()
      schedulePersist()
      return
    }
    const file = blobPath(key)
    const temp = path.join(rootDir, `.${key}-${process.pid}-${randomUUID()}.tmp`)
    await fs.promises.writeFile(temp, buffer)
    await fs.promises.rename(temp, file)
    diskEntries.set(key, {
      bytes: buffer.byteLength,
      lastAccess: nextAccess(),
      file
    })
    diskBytes += buffer.byteLength
    dirty = true
    await evictToCapacity(key)
    schedulePersist()
  }

  try {
    await initialize()
  } catch (error) {
    diskAvailable = false
    diskEntries.clear()
    sourceKeys.clear()
    diskBytes = 0
    dirty = false
    console.warn("[thumbs] disk cache unavailable:", error?.message || error)
  }

  return {
    getVersionKey(fileKey) {
      if (closed || typeof fileKey !== "string" || !fileKey) return null
      return versionKeys.get(fileKey) || null
    },
    setVersionKey(fileKey, key) {
      if (closed || typeof fileKey !== "string" || !fileKey) return false
      if (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) return false
      if (versionKeys.get(fileKey) === key) return false
      versionKeys.delete(fileKey)
      versionKeys.set(fileKey, key)
      while (versionKeys.size > VERSION_KEYS_LIMIT) {
        versionKeys.delete(versionKeys.keys().next().value)
      }
      schedulePersist()
      return true
    },
    async get(key) {
      if (closed) return null
      const memoryBuffer = memory.get(key)
      if (memoryBuffer) return { buffer: memoryBuffer, source: "memory" }
      const diskBuffer = await serial(() => readDisk(key))
      if (!diskBuffer) return null
      memory.put(key, diskBuffer)
      return { buffer: diskBuffer, source: "disk" }
    },

    async put(key, buffer) {
      if (closed) return
      memory.put(key, buffer)
      try {
        await serial(async () => {
          if (closed) return
          await putDisk(key, buffer)
        })
      } catch (error) {
        // 磁盘满、权限变化或单次写入失败时仍可用内存结果完成本次请求。
        console.warn("[thumbs] failed to write disk cache:", error?.message || error)
      }
    },

    async invalidateMany(keys) {
      const unique = [...new Set(keys)].filter(Boolean)
      if (unique.length === 0) return
      for (const key of unique) memory.delete(key)
      await serial(async () => {
        if (!diskAvailable) return
        let changed = false
        for (const key of unique) {
          const entry = diskEntries.get(key)
          if (entry) {
            diskEntries.delete(key)
            diskBytes -= entry.bytes
            changed = true
          }
          for (const [source, sourceKey] of sourceKeys) {
            if (sourceKey === key) sourceKeys.delete(source)
          }
          try {
            await fs.promises.unlink(blobPath(key))
            changed = true
          } catch (error) {
            if (error?.code !== "ENOENT") throw error
          }
        }
        if (changed) {
          dirty = true
          schedulePersist()
        }
      })
    },

    async clear() {
      if (closed) return false
      memory.clear()
      versionKeys.clear()
      await serial(async () => {
        if (closed) return
        if (flushTimer) {
          clearTimeout(flushTimer)
          flushTimer = null
        }
        if (!diskAvailable) {
          diskEntries.clear()
          sourceKeys.clear()
          diskBytes = 0
          dirty = false
          return
        }
        for (const [key, entry] of [...diskEntries]) {
          try {
            await fs.promises.unlink(entry.file)
          } catch (error) {
            if (error?.code !== "ENOENT") throw error
          }
          diskEntries.delete(key)
          diskBytes -= entry.bytes
        }
        diskEntries.clear()
        sourceKeys.clear()
        diskBytes = 0
        dirty = true
        mutationVersion += 1
        await persistIndex()
      })
      memory.clear()
      return true
    },

    setSource(source, key) {
      if (!source || !key || !diskEntries.has(key)) return null
      const normalized = process.platform === "win32"
        ? path.resolve(source).toLowerCase()
        : path.resolve(source)
      const previous = sourceKeys.get(normalized)
      if (previous === key) return null
      sourceKeys.set(normalized, key)
      schedulePersist()
      if (!previous) return null
      for (const mappedKey of sourceKeys.values()) {
        if (mappedKey === previous) return null
      }
      return previous
    },

    keysForSourcePrefix(prefix) {
      const normalizedBase = process.platform === "win32"
        ? path.resolve(prefix).toLowerCase()
        : path.resolve(prefix)
      const normalized = normalizedBase.endsWith(path.sep)
        ? normalizedBase
        : normalizedBase + path.sep
      const keys = []
      for (const [source, key] of sourceKeys) {
        if (source.startsWith(normalized) && diskEntries.has(key)) keys.push(key)
      }
      return keys
    },

    keysForSources(sources) {
      const keys = []
      for (const source of sources) {
        if (!source) continue
        const normalized = process.platform === "win32"
          ? path.resolve(source).toLowerCase()
          : path.resolve(source)
        const key = sourceKeys.get(normalized)
        if (key && diskEntries.has(key)) keys.push(key)
      }
      return keys
    },

    removeSources(sources) {
      for (const source of sources) {
        if (!source) continue
        const normalized = process.platform === "win32"
          ? path.resolve(source).toLowerCase()
          : path.resolve(source)
        if (sourceKeys.delete(normalized)) dirty = true
      }
      if (dirty) schedulePersist()
    },

    removeSourcesUnder(prefix) {
      const normalizedBase = process.platform === "win32"
        ? path.resolve(prefix).toLowerCase()
        : path.resolve(prefix)
      const normalized = normalizedBase.endsWith(path.sep)
        ? normalizedBase
        : normalizedBase + path.sep
      let changed = false
      for (const source of [...sourceKeys.keys()]) {
        if (source.startsWith(normalized)) {
          sourceKeys.delete(source)
          changed = true
        }
      }
      if (changed) schedulePersist()
    },

    async close() {
      if (closed) return
      closed = true
      if (flushTimer) {
        clearTimeout(flushTimer)
        flushTimer = null
      }
      await serial(() => persistIndex()).catch(() => { })
    },

    getStats() {
      return {
        memoryEntries: memory.entries.size,
        memoryBytes: memory.bytes,
        memoryMaxBytes,
        diskEntries: diskEntries.size,
        diskBytes,
        diskMaxBytes,
        diskAvailable,
        directory: rootDir
      }
    }
  }
}
