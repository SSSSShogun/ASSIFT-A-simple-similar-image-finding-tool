import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

const INDEX_FILE = "index.json"
const INDEX_SCHEMA = 1
const INDEX_FLUSH_DELAY_MS = 1200
const CACHE_KEY_PATTERN = /^[0-9a-f]{64}$/
const PHASH_BITS_PATTERN = /^[01]{64}$/

function normalizeLimit(value, fallback) {
  if (value === Infinity) return Infinity
  if (!Number.isFinite(value)) return fallback
  return Math.max(0, Math.floor(value))
}

function isCacheKey(value) {
  return typeof value === "string" && CACHE_KEY_PATTERN.test(value)
}

function isPHash(value) {
  return typeof value === "string" && PHASH_BITS_PATTERN.test(value)
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

class MemoryLru {
  constructor(maxEntries) {
    this.maxEntries = maxEntries
    this.entries = new Map()
  }

  get(key) {
    const entry = this.entries.get(key)
    if (!entry) return null
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.hash
  }

  // 返回因容量淘汰的条数；总容量为 0 时返回 -1 表示未写入。
  put(key, hash) {
    if (this.maxEntries === 0) return -1
    if (this.entries.has(key)) this.entries.delete(key)
    let evicted = 0
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      this.entries.delete(oldestKey)
      evicted += 1
    }
    this.entries.set(key, { hash })
    return evicted
  }
}

// 同一键的内存 LRU 与磁盘 LRU。磁盘只保存可重新计算的哈希索引；
// 索引采用延迟合并写入和原子替换。
export async function createPHashCache({
  directory,
  memoryMaxEntries = 20000,
  diskMaxEntries = 200000
} = {}) {
  if (typeof directory !== "string" || !directory) {
    throw new TypeError("directory is required")
  }

  const rootDir = path.resolve(directory)
  const indexPath = path.join(rootDir, INDEX_FILE)
  const memoryLimit = normalizeLimit(memoryMaxEntries, 20000)
  const diskLimit = normalizeLimit(diskMaxEntries, 200000)
  const memory = new MemoryLru(memoryLimit)
  const diskEntries = new Map()
  const lifetime = {
    memoryHits: 0,
    diskHits: 0,
    misses: 0,
    puts: 0,
    memoryEvictions: 0,
    diskEvictions: 0,
    indexWrites: 0,
    indexWriteErrors: 0
  }

  let diskAvailable = true
  let closed = false
  let dirty = false
  let mutationVersion = 0
  let flushTimer = null
  let serialTail = Promise.resolve()
  let closePromise = null
  let accessClock = Date.now()

  function nextAccess() {
    accessClock = Math.max(Date.now(), accessClock + 1)
    return accessClock
  }

  function serial(task) {
    const next = serialTail.then(task, task)
    serialTail = next.catch(() => {})
    return next
  }

  async function persistIndex() {
    if (!dirty || !diskAvailable) return
    const snapshotVersion = mutationVersion
    const entries = {}
    for (const [key, entry] of diskEntries) {
      entries[key] = { hash: entry.hash, lastAccess: entry.lastAccess }
    }
    const temp = path.join(
      rootDir,
      `.index-${process.pid}-${randomUUID()}.tmp`
    )
    try {
      await fs.promises.writeFile(
        temp,
        JSON.stringify({ schema: INDEX_SCHEMA, entries })
      )
      await fs.promises.rename(temp, indexPath)
      lifetime.indexWrites += 1
      if (snapshotVersion === mutationVersion) dirty = false
    } catch (error) {
      await fs.promises.unlink(temp).catch(() => {})
      throw error
    }
  }

  function schedulePersist() {
    dirty = true
    mutationVersion += 1
    if (flushTimer || closed) return
    flushTimer = setTimeout(() => {
      flushTimer = null
      if (closed) return
      serial(() => persistIndex()).catch((error) => {
        lifetime.indexWriteErrors += 1
        console.warn(
          "[phash-cache] failed to persist cache index:",
          error?.message || error
        )
      })
    }, INDEX_FLUSH_DELAY_MS)
    flushTimer.unref?.()
  }

  function evictDiskOverCapacity() {
    if (diskLimit === Infinity) return 0
    let evicted = 0
    while (diskEntries.size > diskLimit) {
      const oldestKey = diskEntries.keys().next().value
      diskEntries.delete(oldestKey)
      evicted += 1
    }
    return evicted
  }

  function touchDisk(key) {
    const entry = diskEntries.get(key)
    if (!entry) return
    entry.lastAccess = nextAccess()
    diskEntries.delete(key)
    diskEntries.set(key, entry)
    schedulePersist()
  }

  async function initialize() {
    await fs.promises.mkdir(rootDir, { recursive: true })
    const names = await fs.promises.readdir(rootDir)
    for (const name of names) {
      if (name.startsWith(".index-") && name.endsWith(".tmp")) {
        await fs.promises.unlink(path.join(rootDir, name)).catch(() => {})
      }
    }

    let parsed = null
    let rewriteNeeded = true
    try {
      parsed = JSON.parse(await fs.promises.readFile(indexPath, "utf8"))
      if (
        !isPlainObject(parsed)
        || parsed.schema !== INDEX_SCHEMA
        || !isPlainObject(parsed.entries)
      ) {
        console.warn("[phash-cache] ignoring invalid cache index")
        parsed = null
      } else {
        rewriteNeeded = false
      }
    } catch (error) {
      if (error?.code !== "ENOENT") {
        console.warn(
          "[phash-cache] ignoring unreadable cache index:",
          error?.message || error
        )
      }
    }

    if (parsed) {
      const loaded = []
      const rawEntries = Object.entries(parsed.entries)
      for (const [key, raw] of rawEntries) {
        if (
          !isCacheKey(key)
          || !isPlainObject(raw)
          || !isPHash(raw.hash)
        ) {
          rewriteNeeded = true
          continue
        }
        const lastAccess = Number.isFinite(raw.lastAccess) && raw.lastAccess > 0
          ? raw.lastAccess
          : 0
        loaded.push({ key, hash: raw.hash, lastAccess })
      }
      loaded.sort((a, b) => a.lastAccess - b.lastAccess)
      for (const entry of loaded) {
        diskEntries.set(entry.key, {
          hash: entry.hash,
          lastAccess: entry.lastAccess
        })
        accessClock = Math.max(accessClock, entry.lastAccess)
      }
      if (loaded.length !== rawEntries.length) rewriteNeeded = true
    }

    if (evictDiskOverCapacity() > 0) rewriteNeeded = true
    if (rewriteNeeded) schedulePersist()
  }

  try {
    await initialize()
  } catch (error) {
    diskAvailable = false
    diskEntries.clear()
    dirty = false
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    console.warn(
      "[phash-cache] disk cache unavailable:",
      error?.message || error
    )
  }

  async function get(key) {
    if (closed || !isCacheKey(key)) return null
    const memoryHash = memory.get(key)
    if (memoryHash !== null) {
      lifetime.memoryHits += 1
      touchDisk(key)
      return { hash: memoryHash, source: "memory" }
    }
    if (!diskAvailable) {
      lifetime.misses += 1
      return null
    }
    const entry = diskEntries.get(key)
    if (!entry) {
      lifetime.misses += 1
      return null
    }
    lifetime.diskHits += 1
    entry.lastAccess = nextAccess()
    diskEntries.delete(key)
    diskEntries.set(key, entry)
    schedulePersist()
    const evicted = memory.put(key, entry.hash)
    if (evicted > 0) lifetime.memoryEvictions += evicted
    return { hash: entry.hash, source: "disk" }
  }

  async function put(key, hash) {
    if (closed || !isCacheKey(key) || !isPHash(hash)) return false
    const memoryResult = memory.put(key, hash)
    const storedInMemory = memoryResult !== -1
    if (memoryResult > 0) lifetime.memoryEvictions += memoryResult

    let storedOnDisk = false
    if (diskAvailable && diskLimit > 0) {
      const previous = diskEntries.get(key)
      if (previous) diskEntries.delete(key)
      diskEntries.set(key, { hash, lastAccess: nextAccess() })
      const diskEvicted = evictDiskOverCapacity()
      if (diskEvicted > 0) lifetime.diskEvictions += diskEvicted
      schedulePersist()
      storedOnDisk = true
    }
    if (!storedInMemory && !storedOnDisk) return false
    lifetime.puts += 1
    return true
  }

  async function close() {
    if (closePromise) return closePromise
    closed = true
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    closePromise = serial(async () => {
      if (!diskAvailable) return
      try {
        await persistIndex()
      } catch (error) {
        lifetime.indexWriteErrors += 1
        console.warn(
          "[phash-cache] failed to persist cache index during close:",
          error?.message || error
        )
      }
    })
    await closePromise
  }

  function getStats() {
    return {
      memoryEntries: memory.entries.size,
      memoryMaxEntries: memoryLimit,
      diskEntries: diskEntries.size,
      diskMaxEntries: diskLimit,
      diskAvailable,
      directory: rootDir,
      lifetime: { ...lifetime }
    }
  }

  return { get, put, close, getStats }
}
