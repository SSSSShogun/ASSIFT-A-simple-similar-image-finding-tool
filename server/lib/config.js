import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

// 源码根目录（开发态）：server/lib/config.js 上两级
export const SOURCE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".."
)

function defaultCacheRoot() {
  const appData = process.env.APPDATA
    || (process.platform === "win32"
      ? path.join(os.homedir(), "AppData", "Roaming")
      : path.join(os.homedir(), ".assift"))
  return path.join(appData, "ASSIFT", "cache")
}

function defaultThumbnailCacheDir() {
  return path.join(defaultCacheRoot(), "thumbnails")
}

function defaultPHashCacheDir() {
  return path.join(defaultCacheRoot(), "phash")
}

// 运行时配置。由 startServer()/configure() 在启动时写入，之后只读。
// appDir: 手动传入的相对目录的基准路径；开发态为项目根，打包后为 exe 所在目录
// distDir: 前端构建产物目录
// pickDirectory: (prompt) => Promise<string|null>，为空时回退 PowerShell 选择器
// deleteFile: (abs) => Promise<void>，可注入替代实现；默认永久删除文件
// workerScript: hash worker 脚本绝对路径，为空时使用 lib/hash-worker.js
const state = {
  appDir: SOURCE_ROOT,
  distDir: path.join(SOURCE_ROOT, "dist"),
  pickDirectory: null,
  deleteFile: null,
  workerScript: null,
  thumbnailCacheDir: defaultThumbnailCacheDir(),
  thumbnailMemoryBytes: 96 * 1024 * 1024,
  thumbnailDiskBytes: 128 * 1024 * 1024,
  thumbnailConcurrency: 8,
  phashCacheDir: defaultPHashCacheDir(),
  phashMemoryEntries: 20000,
  phashDiskEntries: 200000
}

// 合并外部传入的配置；未提供的字段保持原值
export function configure(next = {}) {
  if (typeof next.appDir === "string" && next.appDir) {
    state.appDir = path.resolve(next.appDir)
  }
  if (typeof next.distDir === "string" && next.distDir) {
    state.distDir = path.resolve(next.distDir)
  }
  if (typeof next.pickDirectory === "function") {
    state.pickDirectory = next.pickDirectory
  }
  if (typeof next.deleteFile === "function") {
    state.deleteFile = next.deleteFile
  }
  if (typeof next.workerScript === "string" && next.workerScript) {
    state.workerScript = path.resolve(next.workerScript)
  }
  if (typeof next.thumbnailCacheDir === "string" && next.thumbnailCacheDir) {
    state.thumbnailCacheDir = path.resolve(next.thumbnailCacheDir)
  }
  if (typeof next.phashCacheDir === "string" && next.phashCacheDir) {
    state.phashCacheDir = path.resolve(next.phashCacheDir)
  }
  for (
    const key of [
      "thumbnailMemoryBytes",
      "thumbnailDiskBytes",
      "thumbnailConcurrency"
    ]
  ) {
    if (Number.isFinite(next[key]) && next[key] > 0) state[key] = next[key]
  }
  for (const key of ["phashMemoryEntries", "phashDiskEntries"]) {
    if (Number.isFinite(next[key]) && next[key] >= 0) {
      state[key] = Math.floor(next[key])
    }
  }
  return state
}

export function getConfig() {
  return state
}
