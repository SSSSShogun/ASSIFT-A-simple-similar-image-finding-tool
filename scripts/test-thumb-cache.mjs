import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import sharp from "sharp"
import {
  addRoot,
  deleteImage,
  listImages,
  removeRoot,
  stopLibraryWatchers
} from "../server/lib/library.js"
import { createThumbnailStore } from "../server/lib/thumb-store.js"
import { createThumbnailService, thumbnailKey } from "../server/lib/thumb.js"

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const tempRoot = fs.mkdtempSync(path.join(projectRoot, "temp", "h1-thumb-"))
const imageDir = path.join(tempRoot, "images")
const cacheA = path.join(tempRoot, "cache-a")
const cacheB = path.join(tempRoot, "cache-b")

async function image(file, seed) {
  const width = 640
  const height = 420
  const pixels = Buffer.alloc(width * height * 3)
  for (let index = 0; index < pixels.length; index += 3) {
    const pixel = Math.floor(index / 3)
    const x = pixel % width
    const y = Math.floor(pixel / width)
    pixels[index] = (x + seed * 17) % 256
    pixels[index + 1] = (y + seed * 31) % 256
    pixels[index + 2] = (x + y + seed * 47) % 256
  }
  await sharp(pixels, { raw: { width, height, channels: 3 } })
    .png()
    .toFile(file)
}

async function waitForRun(service) {
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    const status = service.getStatus()
    if (status.background.phase === "done" || status.background.phase === "idle") {
      return status
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error("thumbnail background run timed out")
}

function webpFiles(directory) {
  return fs
    .readdirSync(directory, { recursive: true })
    .filter((name) => name.endsWith(".webp"))
}

function fakeWebp(bytes) {
  const buffer = Buffer.alloc(bytes)
  buffer.write("RIFF", 0, "ascii")
  buffer.write("WEBP", 8, "ascii")
  return buffer
}

async function run() {
  fs.mkdirSync(imageDir, { recursive: true })
  const aAbs = path.join(imageDir, "a.png")
  const bAbs = path.join(imageDir, "b.png")
  const cAbs = path.join(imageDir, "c.png")
  await Promise.all([image(aAbs, 3), image(cAbs, 7)])
  fs.copyFileSync(aAbs, bAbs)

  const added = addRoot(imageDir)
  assert.equal(added.ok, true)
  const rootId = added.roots[0].id
  const relA = `${rootId}/a.png`
  const relB = `${rootId}/b.png`
  const relC = `${rootId}/c.png`

  // 图库扫描接口已异步化。
  const listing = listImages()
  assert.equal(typeof listing.then, "function")
  const files = await listing
  assert.equal(files.length, 3)

  // 同一内容的两个文件共享内存缓存，主缩略图尺寸固定。
  const first = await createThumbnailService({
    cacheDir: cacheA,
    memoryMaxBytes: 8 * 1024 * 1024,
    diskMaxBytes: 64 * 1024 * 1024,
    concurrency: 4
  })
  const coldStarted = performance.now()
  const thumbA = await first.getThumbnail(relA)
  const coldMs = performance.now() - coldStarted
  assert.ok(thumbA?.buffer)
  const metadata = await sharp(thumbA.buffer).metadata()
  assert.equal(metadata.width, 200)
  assert.equal(metadata.height, 200)
  const thumbB = await first.getThumbnail(relB)
  assert.deepEqual(thumbB.buffer, thumbA.buffer)
  assert.equal(thumbB.etag, thumbA.etag)
  let status = first.getStatus()
  assert.equal(status.lifetime.generated, 1)
  assert.equal(status.lifetime.memoryHits, 1)
  assert.equal(status.cache.memoryEntries, 1)
  assert.equal(status.cache.diskEntries, 1)
  await first.close()

  // 新实例没有旧内存，但能从同一个磁盘目录直接取得同一内容键。
  const second = await createThumbnailService({
    cacheDir: cacheA,
    memoryMaxBytes: 8 * 1024 * 1024,
    diskMaxBytes: 64 * 1024 * 1024,
    concurrency: 4
  })
  const diskStarted = performance.now()
  const shared = await second.getThumbnail(relA)
  const diskMs = performance.now() - diskStarted
  assert.deepEqual(shared.buffer, thumbA.buffer)
  assert.equal(shared.etag, thumbA.etag)
  status = second.getStatus()
  assert.equal(status.lifetime.diskHits, 1)
  assert.equal(status.lifetime.generated, 0)
  console.log(
    `Disk reuse sample: cold ${coldMs.toFixed(1)} ms, shared disk ${diskMs.toFixed(1)} ms`
  )

  // 内存预算装不下一张图时，两次读取都从磁盘命中，不会误报内存命中。
  const tinyMemory = await createThumbnailService({
    cacheDir: cacheA,
    memoryMaxBytes: 1,
    diskMaxBytes: 64 * 1024 * 1024,
    concurrency: 4
  })
  await tinyMemory.getThumbnail(relA)
  await tinyMemory.getThumbnail(relA)
  assert.equal(tinyMemory.getStatus().lifetime.diskHits, 2)
  assert.equal(tinyMemory.getStatus().cache.memoryEntries, 0)
  await tinyMemory.close()
  await second.close()

  // 后台任务自动批处理：相同内容只生成一次，损坏或不存在的项计入失败。
  const background = await createThumbnailService({
    cacheDir: cacheB,
    memoryMaxBytes: 8 * 1024 * 1024,
    diskMaxBytes: 64 * 1024 * 1024,
    concurrency: 4
  })
  const start = background.schedulePrewarm([relA, relB, relC, `${rootId}/missing.png`])
  assert.equal(start.total, 4)
  status = await waitForRun(background)
  assert.equal(status.background.phase, "done")
  assert.equal(status.background.completed, 4)
  assert.equal(status.background.generated, 2)
  assert.equal(status.background.memoryHits, 1)
  assert.equal(status.background.failed, 1)
  assert.equal(status.cache.diskEntries, 2)

  // 删除一个仍有同内容图片引用的文件不清共享项；最后一个引用删除后才清理。
  let prepared = await background.prepareRemoval(relA)
  assert.equal((await deleteImage(relA)).ok, true)
  await background.commitRemoval(relA, prepared)
  assert.equal(background.getStatus().cache.diskEntries, 2)
  assert.ok((await background.getThumbnail(relB)).buffer.length > 0)
  prepared = await background.prepareRemoval(relB)
  assert.equal((await deleteImage(relB)).ok, true)
  await background.commitRemoval(relB, prepared)
  assert.equal(background.getStatus().cache.diskEntries, 1)

  // 跨实例替换同一路径内容后，新旧内容键都保留，由全局磁盘 LRU 淘汰。
  await background.close()
  await image(cAbs, 11)
  const replaced = await createThumbnailService({
    cacheDir: cacheB,
    memoryMaxBytes: 8 * 1024 * 1024,
    diskMaxBytes: 64 * 1024 * 1024,
    concurrency: 4
  })
  const newThumb = await replaced.getThumbnail(relC)
  assert.ok(newThumb.buffer.length > 0)
  assert.equal(replaced.getStatus().cache.diskEntries, 2)
  assert.equal(replaced.getStatus().lifetime.generated, 1)
  await replaced.close()

  // 移除目录只取消未完成任务并解除引用，已生成的磁盘缩略图继续保留。
  const late = await createThumbnailService({
    cacheDir: cacheB,
    memoryMaxBytes: 8 * 1024 * 1024,
    diskMaxBytes: 64 * 1024 * 1024,
    concurrency: 4
  })
  late.schedulePrewarm([relC])
  await late.invalidateRoot({ id: rootId, abs: imageDir })
  status = await waitForRun(late)
  assert.equal(status.cache.diskEntries, 2)
  assert.equal(webpFiles(cacheB).length, 2)
  assert.equal(late.getStatus().pendingTasks, 0)
  await late.close()

  // 独立的 LRU 容量与访问顺序验收，包括重启后的索引恢复。
  const storeDir = path.join(tempRoot, "lru-store")
  const store = await createThumbnailStore({
    directory: storeDir,
    memoryMaxBytes: 1,
    diskMaxBytes: 160
  })
  const keyA = "a".repeat(64)
  const keyB = "b".repeat(64)
  const keyC = "c".repeat(64)
  await store.put(keyA, fakeWebp(80))
  await store.put(keyB, fakeWebp(80))
  assert.equal((await store.get(keyA)).source, "disk")
  await store.put(keyC, fakeWebp(80))
  assert.equal(await store.get(keyB), null)
  assert.ok(await store.get(keyA))
  assert.ok(await store.get(keyC))
  assert.equal(store.getStats().diskEntries, 2)
  assert.equal(store.getStats().diskBytes, 160)
  await store.close()
  const reopened = await createThumbnailStore({
    directory: storeDir,
    memoryMaxBytes: 1,
    diskMaxBytes: 160
  })
  assert.ok(await reopened.get(keyA))
  assert.ok(await reopened.get(keyC))
  assert.equal(await reopened.get(keyB), null)
  await reopened.close()

  const blockedDirectory = path.join(tempRoot, "not-a-directory")
  fs.writeFileSync(blockedDirectory, "occupied")
  const memoryOnly = await createThumbnailStore({
    directory: blockedDirectory,
    memoryMaxBytes: 1024,
    diskMaxBytes: 1024
  })
  await memoryOnly.put(keyA, fakeWebp(80))
  assert.equal((await memoryOnly.get(keyA)).source, "memory")
  assert.equal(memoryOnly.getStats().diskAvailable, false)
  await memoryOnly.close()

  assert.notEqual(thumbnailKey("content-a"), thumbnailKey("content-b"))
  assert.equal(thumbnailKey("content-a"), thumbnailKey("content-a"))
  assert.equal(removeRoot(imageDir).ok, true)
  console.log(
    "THUMB CACHE TEST PASSED: shared disk, master asset, LRU, background progress, cancellation and cache retention"
  )
}

try {
  await run()
} finally {
  stopLibraryWatchers()
  const resolved = path.resolve(tempRoot)
  assert.ok(resolved.startsWith(path.resolve(projectRoot, "temp") + path.sep))
  fs.rmSync(resolved, { recursive: true, force: true })
}
