import express from "express"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { configure, getConfig } from "./lib/config.js"
import {
  addRoot,
  deleteImage,
  getImageFile,
  listCurrentRoots,
  listImages,
  openNativeSelection,
  removeRoot,
  stopLibraryWatchers,
  subscribeLibrary
} from "./lib/library.js"
import { createPHashCache } from "./lib/phash-cache.js"
import { PHASH_ALGORITHM_VERSION } from "./lib/phash.js"
import sharp from "./lib/sharp-no-cache.js"
import { computeSimilarity } from "./lib/similarity.js"
import { createThumbnailService, etagMatches } from "./lib/thumb.js"

const DEFAULT_PORT = 3000
const DEFAULT_HOST = "127.0.0.1"

// 不同根目录可能包含同名文件；ZIP 条目必须使用唯一名称，避免静默覆盖。
function uniqueArchiveName(name, usedNames) {
  const ext = path.extname(name)
  const stem = ext ? name.slice(0, -ext.length) : name
  let candidate = name
  let suffix = 2
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${stem} (${suffix})${ext}`
    suffix += 1
  }
  usedNames.add(candidate.toLowerCase())
  return candidate
}

// 创建 Express 应用（不含监听），供桌面端与 Node 直跑共用
export function createApp({ thumbnailService, phashCache } = {}) {
  if (!thumbnailService) throw new Error("thumbnailService is required")
  const app = express()
  app.use(express.json({ limit: "20mb" }))

  // ---- 图库 API ----
  // 列出图片
  app.get("/api/files", async (_req, res) => {
    try {
      const files = await listImages()
      res.json(files)
      thumbnailService.schedulePrewarm(files.map((file) => file.path))
    } catch (error) {
      console.warn("[server] failed to list images:", error?.message || error)
      res.status(500).json({ error: "index-1" })
    }
  })

  // 返回单张图片
  app.get("/api/files/image", (req, res) => {
    const rel = typeof req.query.path === "string" ? req.query.path : ""
    const abs = getImageFile(rel)
    if (!abs) {
      res.status(404).json({ error: "index-1" })
      return
    }
    res.sendFile(abs)
  })

  // 返回缩略图
  app.get("/api/files/thumb", async (req, res) => {
    const rel = typeof req.query.path === "string" ? req.query.path : ""
    const entry = await thumbnailService.getThumbnail(rel)
    if (!entry) {
      res.status(404).json({ error: "index-1" })
      return
    }
    res.setHeader("ETag", entry.etag)
    res.setHeader("Cache-Control", "private, no-cache")
    if (etagMatches(req.headers["if-none-match"], entry.etag)) {
      res.status(304).end()
      return
    }
    res.setHeader("Content-Type", "image/webp")
    res.send(entry.buffer)
  })

  // 服务端在返回图片清单后已经自动调度预热；这里保留显式调度入口。
  app.post("/api/thumbs/prewarm", async (req, res) => {
    const { paths } = req.body || {}
    if (!Array.isArray(paths)) {
      res.status(400).json({ error: "index-2" })
      return
    }
    const status = thumbnailService.schedulePrewarm(paths, { reconcile: false })
    res.status(202).json(status)
  })

  app.get("/api/thumbs/status", (_req, res) => {
    res.json(thumbnailService.getStatus())
  })

  app.post("/api/thumbs/clear", async (_req, res) => {
    try {
      await thumbnailService.clearCache()
      res.json({ ok: true, status: thumbnailService.getStatus() })
    } catch (error) {
      console.warn("[server] failed to clear thumbnail cache:", error?.message || error)
      res.status(500).json({ error: "thumbs-clear-failed" })
    }
  })

  app.get("/api/phash-cache/status", (_req, res) => {
    if (!phashCache) {
      res.json({ enabled: false })
      return
    }
    res.json({ enabled: true, ...phashCache.getStats() })
  })

  // 批量读取图片分辨率
  app.post("/api/files/dimensions", async (req, res) => {
    const { paths } = req.body || {}
    if (!Array.isArray(paths)) {
      res.status(400).json({ error: "index-2" })
      return
    }
    const dims = {}
    const CONCURRENCY = 16
    const total = paths.length
    let next = 0

    const worker = async () => {
      while (next < total) {
        const rel = paths[next]
        next += 1
        if (typeof rel !== "string" || !rel) continue
        const abs = getImageFile(rel)
        if (!abs) continue
        try {
          const meta = await sharp(abs, { limitInputPixels: false }).metadata()
          if (meta.width && meta.height) {
            dims[rel] = {
              width: meta.width,
              height: meta.height,
              product: meta.width * meta.height
            }
          }
        } catch {
        }
      }
    }

    await Promise.all(
      Array.from({ length: Math.max(1, Math.min(CONCURRENCY, total)) }, worker)
    )

    res.json({ dims })
  })

  // 删除图片
  app.delete("/api/files", async (req, res) => {
    const { path: rel } = req.body || {}
    if (typeof rel !== "string" || !rel) {
      res.status(400).json({ error: "index-3" })
      return
    }
    let preparedThumbnail = null
    try {
      preparedThumbnail = await thumbnailService.prepareRemoval(rel)
    } catch {
      // 缩略图清理失败不能妨碍用户明确确认的图片删除。
    }
    const result = await deleteImage(rel)
    if (!result.ok) {
      const failures = {
        "invalid-path": [400, "delete-invalid"],
        "not-found": [404, "delete-not-found"],
        unsupported: [501, "delete-unsupported"],
        "delete-failed": [500, "delete-failed"]
      }
      const [status, error] = failures[result.reason] || [
        500,
        "delete-failed"
      ]
      res.status(status).json({
        error,
        ...(result.detail ? { detail: result.detail } : {})
      })
      return
    }
    try {
      await thumbnailService.commitRemoval(rel, preparedThumbnail)
    } catch (error) {
      console.warn("[server] thumbnail cleanup failed:", error?.message || error)
    }
    res.json({ ok: true })
  })

  // ---- 目录与运行时根目录管理 ----
  // 当前全部根目录
  app.get("/api/roots", (_req, res) => {
    res.json(listCurrentRoots())
  })

  // 文件系统监听或目录增删后通知前端重新读取；断线由 EventSource 自动重连。
  app.get("/api/events", (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    })
    res.write(": connected\n\n")
    res.flushHeaders()

    const unsubscribe = subscribeLibrary((event) => {
      if (!res.writableEnded) res.write(`data:${JSON.stringify(event)}\n\n`)
    })
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(": keepalive\n\n")
    }, 15000)
    heartbeat.unref?.()

    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      clearInterval(heartbeat)
      unsubscribe()
    }
    req.on("close", cleanup)
    res.on("error", cleanup)
  })

  // 运行时添加目录：校验 + 去重
  app.post("/api/dirs/add", async (req, res) => {
    let selectedPath
    try {
      selectedPath = await openNativeSelection(req.body?.prompt)
    } catch (e) {
      console.warn("[server] directory picker failed:", e?.message || e)
      res.status(500).json({ error: "index-6" })
      return
    }
    // 取消或未选择则静默处理
    if (typeof selectedPath !== "string" || !selectedPath.trim()) {
      return res.json({ ok: false, cancelled: true })
    }
    const result = addRoot(selectedPath)
    if (!result.ok) {
      return res.status(400).json({ error: result.reason })
    }
    return res.json({ ok: true, roots: result.roots })
  })

  // 移除运行时添加的目录
  app.post("/api/dirs/remove", async (req, res) => {
    const { path: p } = req.body || {}
    const result = removeRoot(p)
    if (!result.ok) {
      return res.status(400).json({ error: result.reason })
    }
    try {
      await thumbnailService.invalidateRoot({
        id: result.rootId,
        abs: result.rootAbs
      })
    } catch (error) {
      console.warn("[server] thumbnail root cleanup failed:", error?.message || error)
    }
    res.json({ ok: true, roots: result.roots })
  })

  // ---- 下载：把选中的图片打包为带 ASSIFT 名称的 ZIP ----
  app.get("/api/files/download", async (req, res) => {
    const raw = req.query.paths
    const list = Array.isArray(raw) ? raw : raw ? [raw] : []
    const JSZip = (await import("jszip")).default
    const zip = new JSZip()
    const usedNames = new Set()
    for (const rel of list) {
      const abs = getImageFile(typeof rel === "string" ? rel : "")
      if (!abs) continue
      const archiveName = uniqueArchiveName(path.basename(rel), usedNames)
      zip.file(archiveName, fs.readFileSync(abs))
    }
    const buf = await zip.generateAsync({ type: "nodebuffer" })
    res.setHeader("Content-Type", "application/zip")
    res.setHeader(
      "Content-Disposition",
      "attachment; filename=\"ASSIFT-selected-images.zip\""
    )
    res.send(buf)
  })

  // ---- 相似性计算 ----
  app.post("/api/similarity", async (req, res) => {
    const { method, paths, params } = req.body || {}
    if (typeof method !== "string" || !Array.isArray(paths)) {
      res.status(400).json({ error: "index-5" })
      return
    }
    const library = await listImages()
    const byPath = new Map(library.map((m) => [m.path, m]))
    const metas = paths
      .map((p) => (typeof p === "string" ? byPath.get(p) : undefined))
      .filter(Boolean)

    const task = { aborted: false }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive"
    })
    res.flushHeaders()

    res.on("close", () => {
      task.aborted = true
    })

    try {
      const { groups } = await computeSimilarity(method, metas, params || {}, {
        onProgress: (done, total) => {
          res.write(`data:${JSON.stringify({ kind: "progress", done, total })}\n\n`)
        },
        shouldAbort: () => task.aborted,
        hashCache: phashCache
      })
      if (!res.writableEnded) {
        res.write(`data:${JSON.stringify({ kind: "done", groups })}\n\n`)
      }
    } catch (e) {
      res.write(`data:${JSON.stringify({ kind: "error", error: String(e?.message || e) })}\n\n`)
    } finally {
      if (!res.writableEnded) res.end()
    }
  })

  // ---- 静态托管前端 ----
  const distDir = getConfig().distDir
  const indexHtml = path.join(distDir, "index.html")
  if (!fs.existsSync(indexHtml)) {
    app.use((_req, res) => {
      res
        .status(503)
        .type("text/plain")
        .send(`Frontend build not found at ${distDir}. Run "npm run build" first.`)
    })
    return app
  }

  app.use(express.static(distDir))

  // SPA 兜底
  app.use((_req, res) => {
    res.sendFile(indexHtml)
  })

  return app
}

// 启动服务：默认随机端口 + 仅监听回环地址，供 Electron 内嵌使用
// options: appDir / distDir / pickDirectory / deleteFile / workerScript / port / host
export async function startServer(options = {}) {
  const { port = 0, host = DEFAULT_HOST } = options

  configure(options)

  const thumbnailService = await createThumbnailService({
    cacheDir: options.thumbnailCacheDir,
    memoryMaxBytes: options.thumbnailMemoryBytes,
    diskMaxBytes: options.thumbnailDiskBytes,
    concurrency: options.thumbnailConcurrency
  })
  const config = getConfig()
  let phashCache
  try {
    phashCache = await createPHashCache({
      directory: path.join(
        config.phashCacheDir,
        `v${PHASH_ALGORITHM_VERSION}`
      ),
      memoryMaxEntries: config.phashMemoryEntries,
      diskMaxEntries: config.phashDiskEntries
    })
  } catch (error) {
    await thumbnailService.close().catch(() => { })
    throw error
  }
  const app = createApp({ thumbnailService, phashCache })
  const server = http.createServer(app)

  try {
    await new Promise((resolve, reject) => {
      const onError = (err) => reject(err)
      server.once("error", onError)
      server.listen(port, host, () => {
        server.off("error", onError)
        resolve()
      })
    })
  } catch (error) {
    await Promise.allSettled([thumbnailService.close(), phashCache.close()])
    throw error
  }

  const actualPort = server.address().port
  const url = `http://${host}:${actualPort}`

  const close = () =>
    new Promise((resolve) => {
      // 结束长连接（SSE/keep-alive），避免退出时卡住
      stopLibraryWatchers()
      server.closeAllConnections?.()
      server.close(() => {
        Promise.allSettled([thumbnailService.close(), phashCache.close()])
          .then(resolve, resolve)
      })
    })

  return { app, server, port: actualPort, url, close }
}

// 直接 `node server/index.js` 时按浏览器模式启动在固定端口
const isDirectRun = process.argv[1]
  ? import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
  : false

if (isDirectRun) {
  startServer({
    port: Number(process.env.PORT) || DEFAULT_PORT,
    host: process.env.HOST || DEFAULT_HOST
  })
    .then(({ url }) => {
      console.log(
        `[ASSIFT] A Simple Similar Image Finding Tool is running on ${url}`
      )
    })
    .catch((e) => {
      console.error("[ASSIFT] failed to start:", e)
      process.exitCode = 1
    })
}
