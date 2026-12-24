import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { getConfig } from "./config.js"
import { getImageVersionAsync } from "./library.js"
import sharp from "./sharp-no-cache.js"
import { createThumbnailStore } from "./thumb-store.js"

export const THUMBNAIL_ALGORITHM_VERSION = 1
export const THUMBNAIL_MASTER_WIDTH = 200

const RECIPE = {
  version: THUMBNAIL_ALGORITHM_VERSION,
  width: THUMBNAIL_MASTER_WIDTH,
  height: THUMBNAIL_MASTER_WIDTH,
  fit: "cover",
  format: "webp",
  quality: 50,
  downSampling: "cubic",
  effort: 3
}
const RECIPE_ID = JSON.stringify(RECIPE)
const FINGERPRINT_MEMO_LIMIT = 50000
const BACKGROUND_RESOLVER_LIMIT = 8

export function thumbnailKey(contentFingerprint) {
  return createHash("sha256")
    .update(RECIPE_ID)
    .update("\0")
    .update(contentFingerprint)
    .digest("hex")
}

function thumbnailEtag(key) {
  const value = createHash("sha256").update(key).digest("base64url")
  return `"thumb-v${THUMBNAIL_ALGORITHM_VERSION}-${value}"`
}

export function etagMatches(ifNoneMatch, etag) {
  if (typeof ifNoneMatch !== "string" || !ifNoneMatch) return false
  return ifNoneMatch.split(",").some((candidate) => {
    const value = candidate.trim()
    return value === "*" || value === etag || value.replace(/^W\//, "") === etag
  })
}

class StaleVersionError extends Error { }

export async function createThumbnailService(options = {}) {
  const config = getConfig()
  const concurrency = Math.max(
    1,
    Math.floor(options.concurrency || config.thumbnailConcurrency || 8)
  )
  const store = await createThumbnailStore({
    directory: path.join(
      options.cacheDir || config.thumbnailCacheDir,
      `v${THUMBNAIL_ALGORITHM_VERSION}`
    ),
    memoryMaxBytes: options.memoryMaxBytes || config.thumbnailMemoryBytes || 96 * 1024 * 1024,
    diskMaxBytes: options.diskMaxBytes || config.thumbnailDiskBytes || 128 * 1024 * 1024
  })

  const tasks = new Map()
  const highQueue = []
  const lowQueue = []
  const locators = new Map()
  const locatorSources = new Map()
  const locatorsByKey = new Map()
  const fingerprintMemo = new Map()
  const materializationTails = new Map()
  const lifetime = {
    generated: 0,
    memoryHits: 0,
    diskHits: 0,
    failed: 0,
    cancelled: 0,
    stale: 0
  }

  let activeCount = 0
  let activeLowCount = 0
  let pumping = false
  let closed = false
  let taskSequence = 0
  let runSequence = 0
  let backgroundRun = null

  function rememberFingerprint(fileKey, digest) {
    if (fingerprintMemo.has(fileKey)) fingerprintMemo.delete(fileKey)
    fingerprintMemo.set(fileKey, digest)
    while (fingerprintMemo.size > FINGERPRINT_MEMO_LIMIT) {
      fingerprintMemo.delete(fingerprintMemo.keys().next().value)
    }
  }

  async function fingerprint(version, signal) {
    const remembered = fingerprintMemo.get(version.fileKey)
    if (remembered) return remembered
    const hash = createHash("sha256")
    const stream = fs.createReadStream(version.abs, {
      highWaterMark: 256 * 1024,
      signal
    })
    for await (const chunk of stream) hash.update(chunk)
    const current = await getImageVersionAsync(version.locator)
    if (!current || current.fileKey !== version.fileKey) {
      throw new StaleVersionError("source changed while fingerprinting")
    }
    const digest = hash.digest("hex")
    rememberFingerprint(version.fileKey, digest)
    return digest
  }

  function runSnapshot(run) {
    if (!run) {
      return {
        phase: "idle",
        total: 0,
        queued: 0,
        running: 0,
        completed: 0,
        generated: 0,
        memoryHits: 0,
        diskHits: 0,
        failed: 0,
        cancelled: 0
      }
    }
    return {
      id: run.id,
      phase: run.phase,
      total: run.total,
      queued: run.queued,
      running: run.running,
      completed: run.completed,
      generated: run.generated,
      memoryHits: run.memoryHits,
      diskHits: run.diskHits,
      failed: run.failed,
      cancelled: run.cancelled
    }
  }

  function maybeFinishRun(run) {
    if (!run || backgroundRun !== run || run.phase === "done") return
    if (
      run.completed >= run.total
      && run.queued === 0
      && run.running === 0
      && run.resolving === 0
    ) {
      run.phase = "done"
    }
  }

  function recordOutcome(run, task, outcome) {
    if (!run || backgroundRun !== run || task.runId !== run.id) return
    run.completed += 1
    if (outcome.status === "ok") {
      if (outcome.source === "generated") run.generated += 1
      else if (outcome.source === "disk") run.diskHits += 1
      else run.memoryHits += 1
    } else if (outcome.status === "cancelled") {
      run.cancelled += 1
    } else {
      if (outcome.status === "stale") run.stale = (run.stale || 0) + 1
      run.failed += 1
    }
  }

  function finishTask(task, outcome) {
    if (task.settled) return
    task.settled = true
    if (tasks.get(task.version.taskKey) === task) {
      tasks.delete(task.version.taskKey)
    }
    if (task.runId && backgroundRun?.id === task.runId) {
      if (task.status === "queued") backgroundRun.queued -= 1
      else if (task.status === "running") backgroundRun.running -= 1
      backgroundRun.wanted.delete(task.version.locator)
      recordOutcome(backgroundRun, task, outcome)
    }
    if (outcome.status === "ok") {
      if (outcome.source === "generated") lifetime.generated += 1
      else if (outcome.source === "disk") lifetime.diskHits += 1
      else lifetime.memoryHits += 1
    } else if (outcome.status === "cancelled") {
      lifetime.cancelled += 1
    } else if (outcome.status === "stale") {
      lifetime.stale += 1
    } else {
      lifetime.failed += 1
    }
    task.resolve(outcome)
    maybeFinishRun(backgroundRun)
  }

  function cancelTask(task) {
    if (!task || task.settled || task.cancelled) return
    task.cancelled = true
    task.controller.abort()
    if (task.status === "queued") finishTask(task, { status: "cancelled" })
  }

  async function linkLocator(locator, key, source) {
    const previous = locators.get(locator)
    locatorSources.set(locator, source)
    store.setSource(source, key)
    if (previous === key) return
    if (previous) {
      const refs = locatorsByKey.get(previous)
      refs?.delete(locator)
      if (refs?.size === 0) locatorsByKey.delete(previous)
    }
    locators.set(locator, key)
    let refs = locatorsByKey.get(key)
    if (!refs) {
      refs = new Set()
      locatorsByKey.set(key, refs)
    }
    refs.add(locator)
  }

  function unlinkLocator(locator) {
    const key = locators.get(locator)
    if (!key) return null
    locators.delete(locator)
    locatorSources.delete(locator)
    const refs = locatorsByKey.get(key)
    refs?.delete(locator)
    if (refs?.size === 0) locatorsByKey.delete(key)
    return key
  }

  // 不同路径可能拥有相同内容。指纹相同后在内容键上串行：后到任务等前者完成后
  // 再查一次缓存，因此同一内容只解码、编码一次。
  async function materialize(key, task, version) {
    while (true) {
      const previous = materializationTails.get(key)
      if (previous) {
        await previous.catch(() => { })
        continue
      }
      const work = (async () => {
        if (task.cancelled) return { status: "cancelled" }
        const cached = await store.get(key)
        if (cached) {
          return {
            status: "ok",
            source: cached.source,
            buffer: cached.buffer
          }
        }
        const buffer = await sharp(version.abs, { limitInputPixels: false })
          .resize(THUMBNAIL_MASTER_WIDTH, THUMBNAIL_MASTER_WIDTH, { fit: RECIPE.fit, kernel: RECIPE.downSampling })
          .webp({ quality: RECIPE.quality, effort: RECIPE.effort })
          .toBuffer()
        if (task.cancelled) return { status: "cancelled" }
        const current = await getImageVersionAsync(version.locator)
        if (!current || current.taskKey !== version.taskKey) {
          return { status: "stale" }
        }
        await store.put(key, buffer)
        if (task.cancelled || closed) return { status: "cancelled" }
        return { status: "ok", source: "generated", buffer }
      })()
      materializationTails.set(key, work)
      try {
        return await work
      } finally {
        if (materializationTails.get(key) === work) {
          materializationTails.delete(key)
        }
      }
    }
  }

  async function executeTask(task) {
    const { version } = task
    try {
      if (task.cancelled) return { status: "cancelled" }
      // 文件版本未变且缓存仍在时直接复用键
      let key = store.getVersionKey(version.fileKey)
      let cached = key ? await store.get(key) : null
      if (task.cancelled) return { status: "cancelled" }
      if (!cached) {
        const digest = await fingerprint(version, task.controller.signal)
        if (task.cancelled) return { status: "cancelled" }
        key = thumbnailKey(digest)
        cached = await store.get(key)
        if (task.cancelled) return { status: "cancelled" }
      }
      if (cached) {
        const current = await getImageVersionAsync(version.locator)
        if (!current || current.taskKey !== version.taskKey) {
          return { status: "stale" }
        }
        store.setVersionKey(version.fileKey, key)
        await linkLocator(version.locator, key, version.abs)
        return {
          status: "ok",
          source: cached.source,
          entry: { buffer: cached.buffer, etag: thumbnailEtag(key) }
        }
      }

      const materialized = await materialize(key, task, version)
      if (materialized.status !== "ok") return materialized
      const current = await getImageVersionAsync(version.locator)
      if (!current || current.taskKey !== version.taskKey) {
        return { status: "stale" }
      }
      if (task.cancelled || closed) return { status: "cancelled" }
      store.setVersionKey(version.fileKey, key)
      await linkLocator(version.locator, key, version.abs)
      return {
        status: "ok",
        source: materialized.source,
        entry: { buffer: materialized.buffer, etag: thumbnailEtag(key) }
      }
    } catch (error) {
      if (task.cancelled || error?.name === "AbortError") {
        return { status: "cancelled" }
      }
      if (error instanceof StaleVersionError) return { status: "stale" }
      return { status: "failed" }
    }
  }

  function takeQueuedTask() {
    while (highQueue.length > 0) {
      const task = highQueue.pop()
      if (!task.settled && task.status === "queued") return task
    }
    const lowLimit = concurrency > 1 ? concurrency - 1 : 1
    if (activeLowCount >= lowLimit) return null
    while (lowQueue.length > 0) {
      const task = lowQueue.pop()
      if (!task.settled && task.status === "queued") return task
    }
    return null
  }

  function pump() {
    if (pumping || closed) return
    pumping = true
    try {
      while (activeCount < concurrency) {
        const task = takeQueuedTask()
        if (!task) break
        task.status = "running"
        task.controller = new AbortController()
        activeCount += 1
        task.countedAsLow = task.priority === "low"
        if (task.countedAsLow) activeLowCount += 1
        if (task.runId && backgroundRun?.id === task.runId) {
          backgroundRun.queued -= 1
          backgroundRun.running += 1
        }
        executeTask(task)
          .then((outcome) => finishTask(task, outcome))
          .catch(() => finishTask(task, { status: "failed" }))
          .finally(() => {
            activeCount -= 1
            if (task.countedAsLow) activeLowCount -= 1
            pump()
          })
      }
    } finally {
      pumping = false
    }
  }

  function ensureTask(version, priority) {
    let task = tasks.get(version.taskKey)
    if (task) return task
    let resolve
    const promise = new Promise((done) => {
      resolve = done
    })
    task = {
      id: ++taskSequence,
      version,
      promise,
      resolve,
      priority,
      onDemand: priority === "high",
      background: false,
      runId: 0,
      status: "queued",
      cancelled: false,
      settled: false,
      countedAsLow: false,
      controller: null
    }
    tasks.set(version.taskKey, task)
    if (priority === "high") highQueue.push(task)
    else lowQueue.push(task)
    return task
  }

  function attachToRun(task, run) {
    task.background = true
    task.runId = run.id
    if (task.status === "running") run.running += 1
    else run.queued += 1
  }

  function promoteForDemand(task) {
    task.onDemand = true
    if (task.priority === "high") return
    task.priority = "high"
    if (!task.settled && task.status === "queued") highQueue.push(task)
  }

  async function getThumbnail(rel) {
    if (closed || typeof rel !== "string" || !rel) return null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const version = await getImageVersionAsync(rel)
      if (!version || closed) return null
      const task = ensureTask(version, "high")
      promoteForDemand(task)
      pump()
      const outcome = await task.promise
      if (outcome.status === "ok") return outcome.entry
      if (outcome.status !== "stale") return null
    }
    return null
  }

  function schedulePrewarm(rawPaths, { reconcile = true } = {}) {
    if (closed) return runSnapshot(null)
    const paths = [
      ...new Set(
        (Array.isArray(rawPaths) ? rawPaths : []).filter(
          (value) => typeof value === "string" && value
        )
      )
    ]
    const wanted = new Set(paths)
    const run = {
      id: ++runSequence,
      phase: "running",
      total: paths.length,
      wanted,
      queued: 0,
      running: 0,
      resolving: 0,
      completed: 0,
      generated: 0,
      memoryHits: 0,
      diskHits: 0,
      failed: 0,
      cancelled: 0
    }
    backgroundRun = run

    for (const task of [...tasks.values()]) {
      if (!task.runId) continue
      // 新清单接管仍需要的任务；旧清单独有的后台任务立即作废。
      task.runId = 0
      task.background = false
      if (!wanted.has(task.version.locator) && !task.onDemand) cancelTask(task)
    }

    if (reconcile) {

      // 只解除引用，不再删除缩略图
      const removedSources = []
      for (const locator of [...locators.keys()]) {
        if (!wanted.has(locator)) {
          const source = locatorSources.get(locator)
          unlinkLocator(locator)
          if (source) removedSources.push(source)
        }
      }
      if (removedSources.length > 0) store.removeSources(removedSources)
    }

    if (paths.length === 0) {
      run.phase = "done"
      return runSnapshot(run)
    }

    let cursor = 0
    const resolverCount = Math.min(BACKGROUND_RESOLVER_LIMIT, paths.length)
    run.resolving = resolverCount
    for (let index = 0; index < resolverCount; index += 1) {
      ; (async () => {
        try {
          while (cursor < paths.length && backgroundRun === run && !closed) {
            const rel = paths[cursor]
            cursor += 1
            const version = await getImageVersionAsync(rel)
            if (backgroundRun !== run || closed) return
            if (!run.wanted.has(rel)) continue
            if (!version) {
              run.wanted.delete(rel)
              run.completed += 1
              run.failed += 1
              continue
            }
            const task = ensureTask(version, "low")
            if (!task.settled && !task.runId) attachToRun(task, run)
            pump()
          }
        } finally {
          if (backgroundRun === run) {
            run.resolving -= 1
            pump()
            maybeFinishRun(run)
          }
        }
      })()
    }
    return runSnapshot(run)
  }

  async function prepareRemoval(rel) {
    if (closed) return null
    const rememberedSource = locatorSources.get(rel)
    if (rememberedSource) {
      const rememberedKey = locators.get(rel) || store.keysForSources([rememberedSource])[0] || ""
      if (rememberedKey) return { key: rememberedKey, source: rememberedSource }
    }
    try {
      const version = await getImageVersionAsync(rel)
      if (!version) return null
      const persistedKey = store.keysForSources([version.abs])[0]
      if (persistedKey) return { key: persistedKey, source: version.abs }
      const versionKey = store.getVersionKey(version.fileKey)
      if (versionKey) return { key: versionKey, source: version.abs }
      const digest = await fingerprint(version, undefined)
      return { key: thumbnailKey(digest), source: version.abs }
    } catch {
      return null
    }
  }

  async function commitRemoval(rel, prepared) {
    for (const task of [...tasks.values()]) {
      if (task.version.locator === rel) cancelTask(task)
    }
    const keys = []
    const source = prepared?.source || locatorSources.get(rel)
    const mapped = unlinkLocator(rel)
    if (mapped) keys.push(mapped)
    if (source) {
      keys.push(...store.keysForSources([source]))
      store.removeSources([source])
    }
    if (prepared?.key && !locatorsByKey.has(prepared.key)) keys.push(prepared.key)
    const unused = [...new Set(keys)].filter((key) => !locatorsByKey.has(key))
    if (unused.length > 0) await store.invalidateMany(unused)
  }

  async function invalidateRoot(root) {
    const prefix = `${root.id}/`
    if (backgroundRun) {
      for (const locator of [...backgroundRun.wanted]) {
        if (!locator.startsWith(prefix)) continue
        backgroundRun.wanted.delete(locator)
        backgroundRun.total -= 1
      }
    }
    for (const task of [...tasks.values()]) {
      if (!task.version.locator.startsWith(prefix)) continue
      if (task.runId && backgroundRun?.id === task.runId) {
        if (task.status === "queued") backgroundRun.queued -= 1
        else if (task.status === "running") backgroundRun.running -= 1
      }
      task.runId = 0
      task.background = false
      cancelTask(task)
    }

    for (const locator of [...locators.keys()]) {
      if (locator.startsWith(prefix)) {
        unlinkLocator(locator)
      }
    }
    const absPrefix = `${root.abs}${path.sep}`
    store.removeSourcesUnder(absPrefix)
    for (const fileKey of [...fingerprintMemo.keys()]) {
      try {
        const abs = JSON.parse(fileKey)?.[0]
        if (typeof abs === "string" && abs.startsWith(absPrefix)) {
          fingerprintMemo.delete(fileKey)
        }
      } catch {
        // 非标准键不会进入指纹表。
      }
    }
    maybeFinishRun(backgroundRun)
  }

  async function clearCache() {
    if (closed) return null
    backgroundRun = null
    const pendingTasks = [...tasks.values()]
    for (const task of pendingTasks) cancelTask(task)
    highQueue.length = 0
    lowQueue.length = 0
    await Promise.allSettled(pendingTasks.map((task) => task.promise))
    locators.clear()
    locatorSources.clear()
    locatorsByKey.clear()
    fingerprintMemo.clear()
    await store.clear()
  }

  async function close() {
    if (closed) return
    closed = true
    for (const task of [...tasks.values()]) cancelTask(task)
    highQueue.length = 0
    lowQueue.length = 0
    await store.close()
  }

  return {
    getThumbnail,
    schedulePrewarm,
    prepareRemoval,
    commitRemoval,
    invalidateRoot,
    clearCache,
    close,
    getStatus() {
      return {
        background: runSnapshot(backgroundRun),
        activeTasks: activeCount,
        pendingTasks: tasks.size,
        lifetime: { ...lifetime },
        cache: store.getStats(),
        masterWidth: THUMBNAIL_MASTER_WIDTH,
        algorithmVersion: THUMBNAIL_ALGORITHM_VERSION
      }
    }
  }
}
