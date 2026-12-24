import {
  app,
  BrowserWindow,
  crashReporter,
  dialog,
  ipcMain,
  Menu,
  screen,
  session,
  shell
} from "electron"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { startServer } from "../server/index.js"
import {
  makeExplicitLanguageState,
  readLanguageStateFile,
  resolveStartupLanguage,
  saveLanguageState,
  SUPPORTED_LANGUAGES
} from "./language-state.mjs"
import { getMainCopy } from "./main-copy.mjs"
import { loadWindowState, saveWindowState } from "./window-state.mjs"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const IS_DEV = !app.isPackaged
const DEV_URL = process.env.ELECTRON_START_URL || ""
const APP_ID = "com.ssssshogun.assift"
const APP_NAME = "A Simple Similar Image Finding Tool (ASSIFT)"
const DEV_URL_TIMEOUT_MS = 30000
const DEV_URL_RETRY_MS = 500
const LOG_MAX_BYTES = 2 * 1024 * 1024
const EARLY_LOG_LIMIT = 200
const SPLASH_MIN_VISIBLE_MS = 650

// 必须在 ready 之前设置，Windows 任务栏分组/通知才使用它
app.setAppUserModelId(APP_ID)
// 没有自定义启动器时由 Electron 自己固定默认数据目录；显式
// --user-data-dir 仍由 Electron 处理，不覆盖调用者指定的位置。
if (!app.commandLine.hasSwitch("user-data-dir")) {
  app.setPath("userData", path.join(app.getPath("appData"), "ASSIFT"))
}

const DEBUG = process.env.ASSIFT_DEBUG === "1"
const earlyLogLines = []
let logFilePath = ""
let effectiveLanguage = "en-US"
let languageState = null
let languageStateFile = ""

function currentCopy() {
  return getMainCopy(effectiveLanguage)
}

function formatLogArgument(value) {
  if (value instanceof Error) return value.stack || value.message
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function appendLog(level, ...args) {
  const line = `[${new Date().toISOString()}] [${process.pid}] [${level}] ${args.map(formatLogArgument).join(" ")
    }\n`
  if (!logFilePath) {
    earlyLogLines.push(line)
    if (earlyLogLines.length > EARLY_LOG_LIMIT) earlyLogLines.shift()
    return
  }
  try {
    fs.appendFileSync(logFilePath, line, "utf8")
  } catch (error) {
    console.error("[ASSIFT] log write failed:", error)
  }
}

function logInfo(...args) {
  appendLog("INFO", ...args)
}

function logWarning(...args) {
  appendLog("WARN", ...args)
}

function logError(...args) {
  appendLog("ERROR", ...args)
}

function debug(...args) {
  if (DEBUG) appendLog("DEBUG", ...args)
}

// 所有应用日志只落在已选 userData 的 logs 目录，不写程序目录或系统 TEMP。
function initializeLogging() {
  try {
    const userData = app.getPath("userData")
    const logDirectory = path.join(userData, "logs")
    fs.mkdirSync(logDirectory, { recursive: true })
    app.setAppLogsPath(logDirectory)
    const target = path.join(logDirectory, "main.log")
    try {
      if (fs.statSync(target).size >= LOG_MAX_BYTES) {
        const previous = path.join(logDirectory, "main.previous.log")
        fs.rmSync(previous, { force: true })
        fs.renameSync(target, previous)
      }
    } catch {
      // 首次启动尚无日志或轮换失败时继续追加。
    }
    logFilePath = target
    if (earlyLogLines.length > 0) {
      fs.appendFileSync(logFilePath, earlyLogLines.join(""), "utf8")
      earlyLogLines.length = 0
    }
    logInfo("logging initialized", logFilePath)
  } catch (error) {
    logFilePath = ""
    console.error("[ASSIFT] unable to initialize file logging:", error)
  }
}

initializeLogging()

// 主进程是桌面语言唯一来源：启动时只解析一次，之后 splash、界面、
// 菜单和主进程对话框都读取同一个有效语言。
function initializeLanguage() {
  languageStateFile = path.join(app.getPath("userData"), "language-state.json")
  const loaded = readLanguageStateFile(languageStateFile)
  if (loaded.status === "unreadable") {
    logWarning("language state unreadable", String(loaded.error?.message || loaded.error))
  } else if (loaded.status === "invalid") {
    logWarning("language state invalid; detecting system language")
  }
  const resolved = resolveStartupLanguage(loaded.value, () => app.getLocale())
  if (resolved.discardedState) {
    logWarning("language state rejected; detecting system language")
  }
  effectiveLanguage = resolved.language
  languageState = resolved.state
  if (!persistLanguageState("startup")) {
    logWarning("language state save failed", languageStateFile)
  }
  logInfo(
    "language initialized",
    JSON.stringify({
      language: effectiveLanguage,
      source: resolved.source,
      mode: languageState.mode
    })
  )
}

function persistLanguageState(reason) {
  if (!languageState || !languageStateFile) return false
  const saved = saveLanguageState(languageStateFile, languageState)
  if (!saved) logWarning("language state save failed", reason, languageStateFile)
  return saved
}

function applyExplicitLanguage(language) {
  if (!SUPPORTED_LANGUAGES.includes(language)) return false
  const next = makeExplicitLanguageState(language, languageState)
  if (!next) return false
  effectiveLanguage = language
  languageState = next
  persistLanguageState("renderer-switch")
  installApplicationMenu()
  logInfo("language changed by renderer", JSON.stringify({ language }))
  return true
}

try {
  crashReporter.start({
    productName: APP_NAME,
    companyName: "ASSIFT",
    submitURL: "",
    uploadToServer: false,
    compress: true
  })
} catch (error) {
  logWarning("crash reporter unavailable", String(error?.message || error))
}

let processErrorDialogShown = false

process.on("unhandledRejection", (reason) => {
  logError("unhandled rejection", reason)
  if (processErrorDialogShown) return
  processErrorDialogShown = true
  try {
    dialog.showErrorBox(currentCopy().unhandledErrorTitle, formatLogArgument(reason))
  } catch {
    // 日志已保留，错误框失败不递归抛错。
  }
})

process.on("uncaughtException", (error, origin) => {
  logError("uncaught exception", origin, error)
  try {
    dialog.showErrorBox(
      currentCopy().fatalErrorTitle,
      `${origin}\n${formatLogArgument(error)}`
    )
  } catch {
    // 即将退出，保留已写入的日志。
  }
  app.exit(1)
})

let win = null
let splashWindow = null
let splashShownAt = 0
let splashCloseTimer = null
let serverHandle = null
let quitting = false
let windowStateSaveTimer = null

function displayWorkAreas() {
  return screen.getAllDisplays().map((display) => display.workArea)
}

function windowStateFile() {
  return path.join(app.getPath("userData"), "window-state.json")
}

function showSplash(language) {
  const splashFile = path.join(
    __dirname,
    language === "zh-CN" ? "splash.html" : "splash-en.html"
  )
  try {
    splashWindow = new BrowserWindow({
      width: 430,
      height: 250,
      frame: false,
      resizable: false,
      movable: false,
      focusable: false,
      show: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      backgroundColor: "#0f1115",
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })
    const currentSplash = splashWindow
    currentSplash.once("ready-to-show", () => {
      if (!currentSplash.isDestroyed() && splashWindow === currentSplash) {
        splashShownAt = Date.now()
        currentSplash.showInactive()
      }
    })
    currentSplash.loadFile(splashFile).catch((error) => {
      logWarning("splash load failed", String(error?.message || error))
    })
  } catch (error) {
    splashWindow = null
    logWarning("splash creation failed", String(error?.message || error))
  }
}

function destroySplashWindow(splash) {
  if (splashCloseTimer) {
    clearTimeout(splashCloseTimer)
    splashCloseTimer = null
  }
  if (splash && !splash.isDestroyed()) splash.destroy()
  if (splashWindow === splash) splashWindow = null
  splashShownAt = 0
}

function closeSplash(immediate = false) {
  const splash = splashWindow
  if (!splash) return
  const elapsed = splashShownAt > 0 ? Date.now() - splashShownAt : SPLASH_MIN_VISIBLE_MS
  if (immediate || elapsed >= SPLASH_MIN_VISIBLE_MS) {
    destroySplashWindow(splash)
    return
  }
  if (!splashCloseTimer) {
    splashCloseTimer = setTimeout(
      () => destroySplashWindow(splash),
      SPLASH_MIN_VISIBLE_MS - elapsed
    )
  }
}

// portable 目标下真实 exe 目录在 PORTABLE_EXECUTABLE_DIR
function resolveAppDir() {
  if (!app.isPackaged) return path.resolve(__dirname, "..")
  return process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(process.execPath)
}

// 供 server 注入：Electron 原生文件夹选择器（以主窗口为父窗口）
function pickDirectory() {
  const options = {
    title: currentCopy().selectFolderTitle,
    properties: ["openDirectory"]
  }
  const parent = win && !win.isDestroyed() ? win : null
  const result = parent
    ? dialog.showOpenDialog(parent, options)
    : dialog.showOpenDialog(options)
  return result.then((r) => (r.canceled ? null : r.filePaths[0] ?? null))
}

// 下载 zip 时弹出另存为对话框，完成后定位到文件
function installDownloadHandler() {
  session.defaultSession.on("will-download", (_event, item) => {
    const copy = currentCopy()
    const id = Date.now()
    const report = (state) => {
      if (!win || win.isDestroyed()) return
      win.webContents.send("assift:download-event", {
        id,
        state,
        receivedBytes: item.getReceivedBytes(),
        totalBytes: item.getTotalBytes()
      })
    }
    report("started")
    const stamp = new Date()
      .toISOString()
      .slice(0, 16)
      .replace(/[:T-]/g, "")
    item.setSaveDialogOptions({
      title: copy.saveArchiveTitle,
      defaultPath: path.join(
        app.getPath("downloads"),
        `ASSIFT-selected-images-${stamp}.zip`
      ),
      filters: [{ name: copy.zipFilterName, extensions: ["zip"] }]
    })
    item.on("updated", () => report("updated"))
    item.once("done", (_e, state) => {
      logInfo("download finished", state)
      if (win && !win.isDestroyed()) {
        win.webContents.send("assift:download-event", {
          id,
          state: "done",
          outcome: state,
          receivedBytes: item.getReceivedBytes(),
          totalBytes: item.getTotalBytes()
        })
      }
      const savePath = item.getSavePath()
      if (state === "completed" && savePath) shell.showItemInFolder(savePath)
    })
  })
}

// 开发服务器的端口通常先于页面就绪；通过 loadURL 重试，避免一次失败就退出。
async function loadDevUrl(url) {
  const deadline = Date.now() + DEV_URL_TIMEOUT_MS
  let attempt = 0
  while (true) {
    attempt += 1
    try {
      await win.loadURL(url)
      return
    } catch (error) {
      if (win.isDestroyed()) throw error
      debug("load dev url failed", `attempt=${attempt}`, String(error?.message || error))
      if (Date.now() >= deadline) {
        const reason = String(error?.message || error)
        throw new Error(
          currentCopy().devLoadFailure(
            url,
            DEV_URL_TIMEOUT_MS / 1000,
            reason
          )
        )
      }
      await new Promise((resolve) => setTimeout(resolve, DEV_URL_RETRY_MS))
    }
  }
}

function persistWindowState(targetWindow) {
  if (!targetWindow || targetWindow.isDestroyed() || targetWindow.isMinimized()) return
  const bounds = targetWindow.getNormalBounds()
  const next = {
    ...bounds,
    maximized: targetWindow.isMaximized()
  }
  const saved = saveWindowState(windowStateFile(), next, displayWorkAreas())
  if (!saved) logWarning("window state save failed", windowStateFile())
}

async function createWindow(url) {
  const iconFile = path.join(app.getAppPath(), "build", "icon.png")
  const savedState = loadWindowState(windowStateFile(), displayWorkAreas())

  const windowOptions = {
    width: savedState.width,
    height: savedState.height,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: "#0f1115",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      additionalArguments: [`--assift-language=${effectiveLanguage}`]
    }
  }
  if (Number.isFinite(savedState.x) && Number.isFinite(savedState.y)) {
    windowOptions.x = savedState.x
    windowOptions.y = savedState.y
  }
  // 打包态的 exe 已嵌入图标，窗口默认继承；开发态显式加载同一份源图标。
  if (!app.isPackaged && fs.existsSync(iconFile)) {
    windowOptions.icon = iconFile
  }
  const currentWindow = new BrowserWindow(windowOptions)
  win = currentWindow
  const scheduleStateSave = () => {
    if (windowStateSaveTimer) clearTimeout(windowStateSaveTimer)
    windowStateSaveTimer = setTimeout(() => {
      windowStateSaveTimer = null
      persistWindowState(currentWindow)
    }, 300)
  }
  currentWindow.on("resize", scheduleStateSave)
  currentWindow.on("move", scheduleStateSave)
  currentWindow.on("maximize", scheduleStateSave)
  currentWindow.on("unmaximize", scheduleStateSave)

  currentWindow.once("ready-to-show", () => {
    if (savedState.maximized) currentWindow.maximize()
    currentWindow.show()
    closeSplash()
    logInfo(
      "window shown",
      JSON.stringify({
        bounds: currentWindow.getNormalBounds(),
        maximized: currentWindow.isMaximized()
      })
    )
  })
  currentWindow.on("close", () => {
    if (windowStateSaveTimer) {
      clearTimeout(windowStateSaveTimer)
      windowStateSaveTimer = null
    }
    persistWindowState(currentWindow)
    logInfo("window closed")
  })
  currentWindow.on("closed", () => {
    if (win === currentWindow) win = null
  })

  currentWindow.webContents.on("render-process-gone", (_e, details) => {
    if (details?.reason === "clean-exit") debug("render-process-gone", JSON.stringify(details))
    else logError("renderer process gone", JSON.stringify(details))
  })
  currentWindow.webContents.on("did-fail-load", (_e, code, desc, failedUrl) => {
    logWarning("did-fail-load", code, desc, failedUrl)
  })
  currentWindow.webContents.on("unresponsive", () => {
    logWarning("renderer unresponsive")
  })

  // 只允许停留在本地源；外部链接交给系统浏览器
  const allowedOrigin = new URL(url).origin
  currentWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
  currentWindow.webContents.on("will-navigate", (event, target) => {
    let targetOrigin = ""
    try {
      targetOrigin = new URL(target).origin
    } catch {
      targetOrigin = ""
    }
    if (targetOrigin === allowedOrigin) return
    event.preventDefault()
    if (/^https?:/i.test(target)) shell.openExternal(target).catch(() => { })
  })

  if (DEV_URL) {
    await loadDevUrl(url)
  } else {
    await currentWindow.loadURL(url)
  }
  // 仅开发服务器模式或显式要求时打开 DevTools，避免普通运行弹调试窗口
  if (IS_DEV && (DEV_URL || process.env.ELECTRON_DEVTOOLS === "1")) {
    currentWindow.webContents.openDevTools({ mode: "detach" })
  }

  return currentWindow
}

function sendMenuAction(action) {
  if (!win || win.isDestroyed()) return
  win.webContents.send("assift:menu-action", action)
}

function showAppMessageBox(options) {
  if (win && !win.isDestroyed()) return dialog.showMessageBox(win, options)
  return dialog.showMessageBox(options)
}

async function clearThumbnailCache() {
  const copy = currentCopy()
  const answer = await showAppMessageBox({
    type: "warning",
    title: copy.menu.clearThumbnailCache,
    buttons: [copy.ok, copy.cancel],
    defaultId: 1,
    cancelId: 1,
    message: copy.clearThumbnailCacheConfirm,
    detail: copy.clearThumbnailCacheDetail
  })
  if (answer.response !== 0) return
  try {
    if (!serverHandle) throw new Error("embedded server is not running")
    const response = await fetch(`${serverHandle.url}/api/thumbs/clear`, { method: "POST" })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    logInfo("thumbnail cache cleared")
    await showAppMessageBox({
      type: "info",
      title: copy.menu.clearThumbnailCache,
      buttons: [copy.ok],
      message: copy.clearThumbnailCacheSuccess
    })
  } catch (error) {
    logError("clear thumbnail cache failed", error)
    await showAppMessageBox({
      type: "error",
      title: copy.menu.clearThumbnailCache,
      buttons: [copy.ok],
      message: copy.clearThumbnailCacheFailed(String(error?.message || error))
    })
  }
}

function installApplicationMenu() {
  const copy = currentCopy()
  const m = copy.menu
  const template = [
    {
      label: m.file,
      submenu: [
        {
          label: m.addFolder,
          accelerator: "CmdOrCtrl+O",
          click: () => sendMenuAction("add-folder")
        },
        {
          label: m.clearThumbnailCache,
          click: () => {
            clearThumbnailCache().catch((error) => {
              logError("clear thumbnail cache failed", error)
            })
          }
        },
        { type: "separator" },
        { label: m.quit, role: "quit" }
      ]
    },
    {
      label: m.view,
      submenu: [
        { label: m.reload, role: "reload" },
        { label: m.forceReload, role: "forceReload" },
        { type: "separator" },
        { label: m.actualSize, role: "resetZoom" },
        { label: m.zoomIn, role: "zoomIn" },
        { label: m.zoomOut, role: "zoomOut" },
        { type: "separator" },
        { label: m.toggleFullscreen, role: "togglefullscreen" },
        ...(IS_DEV
          ? [
            { type: "separator" },
            { label: m.developerTools, role: "toggleDevTools" }
          ]
          : [])
      ]
    },
    {
      label: m.window,
      submenu: [
        { label: m.minimize, role: "minimize" },
        { label: m.closeWindow, role: "close" }
      ]
    },
    {
      label: m.help,
      submenu: [
        {
          label: m.about,
          click: () => {
            const aboutCopy = currentCopy()
            const options = {
              type: "info",
              title: aboutCopy.aboutTitle,
              message: `${aboutCopy.appName} (ASSIFT)`,
              detail: [
                effectiveLanguage === "zh-CN"
                  ? `版本 ${app.getVersion()}`
                  : `Version ${app.getVersion()}`,
                `Electron ${process.versions.electron}`,
                `Chromium ${process.versions.chrome}`,
                "https://github.com/SSSSShogun/ASSIFT-A-simple-similar-image-finding-tool"
              ].join("\n"),
              buttons: [aboutCopy.ok]
            }
            if (win && !win.isDestroyed()) dialog.showMessageBox(win, options)
            else dialog.showMessageBox(options)
          }
        }
      ]
    }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

async function main() {
  initializeLanguage()
  showSplash(effectiveLanguage)
  logInfo(
    "main starting",
    JSON.stringify({
      version: app.getVersion(),
      electron: process.versions.electron,
      packaged: app.isPackaged,
      userData: app.getPath("userData"),
      language: effectiveLanguage
    })
  )
  serverHandle = await startServer({
    appDir: resolveAppDir(),
    distDir: path.join(app.getAppPath(), "dist"),
    workerScript: path.join(app.getAppPath(), "server", "lib", "hash-worker.js"),
    thumbnailCacheDir: path.join(app.getPath("userData"), "cache", "thumbnails"),
    phashCacheDir: path.join(app.getPath("userData"), "cache", "phash"),
    pickDirectory
  })
  logInfo("embedded server listening", serverHandle.url)

  installDownloadHandler()
  installApplicationMenu()

  await createWindow(DEV_URL || serverHandle.url)
  logInfo("window loaded")
}

function registerRendererErrorHandler() {
  ipcMain.on("assift:renderer-error", (_event, details) => {
    if (!details || typeof details !== "object") return
    const kind = typeof details.kind === "string" ? details.kind.slice(0, 80) : "unknown"
    const message = typeof details.message === "string" ? details.message.slice(0, 4000) : ""
    const stack = typeof details.stack === "string" ? details.stack.slice(0, 12000) : ""
    const source = typeof details.source === "string" ? details.source.slice(0, 1000) : ""
    logError("renderer error", kind, message, source, stack)
  })
}

registerRendererErrorHandler()

function registerLanguageHandlers() {
  // 页面重载会重新执行预加载；同步读取主进程当前语言，避免沿用启动参数旧值。
  ipcMain.on("assift:get-language", (event) => {
    event.returnValue = effectiveLanguage
  })
  ipcMain.on("assift:language-changed", (event, language) => {
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return
    applyExplicitLanguage(language)
  })
}

registerLanguageHandlers()

app.on("child-process-gone", (_event, details) => {
  if (details?.reason === "clean-exit") debug("child-process-gone", JSON.stringify(details))
  else logError("child process gone", JSON.stringify(details))
})

// 单实例：第二次启动只聚焦已有窗口
const gotLock = app.requestSingleInstanceLock()
logInfo("single-instance lock", gotLock)

if (!gotLock) {
  app.quit()
} else {
  app.on("second-instance", () => {
    debug("second-instance")
    logInfo("second-instance activation")
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  })

  app.whenReady().then(async () => {
    debug("app ready")
    try {
      await main()
    } catch (error) {
      logError("startup failed", error)
      console.error("[ASSIFT] startup failed:", error)
      closeSplash(true)
      dialog.showErrorBox(currentCopy().startupFailureTitle, String(error?.stack || error))
      app.quit()
    }
  })

  app.on("window-all-closed", () => {
    debug("window-all-closed")
    app.quit()
  })

  // 退出前关闭内嵌服务，释放端口与连接
  app.on("before-quit", (event) => {
    debug("before-quit", "quitting=" + quitting, "hasServer=" + !!serverHandle)
    persistLanguageState("before-quit")
    closeSplash(true)
    if (quitting || !serverHandle) return
    event.preventDefault()
    const handle = serverHandle
    serverHandle = null
    logInfo("closing embedded server")
    handle.close().finally(() => {
      quitting = true
      logInfo("embedded server closed")
      app.quit()
    })
  })

  app.on("activate", () => {
    if (!win && serverHandle) createWindow(DEV_URL || serverHandle.url)
  })
}
