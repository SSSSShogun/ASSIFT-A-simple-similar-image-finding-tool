export const MAIN_COPY = {
  "zh-CN": {
    appName: "简易相似图片查找工具",
    selectFolderTitle: "选择图片文件夹",
    saveArchiveTitle: "保存图片压缩包",
    zipFilterName: "ZIP 压缩包",
    startupFailureTitle: "启动失败",
    unhandledErrorTitle: "程序发生未处理的错误",
    fatalErrorTitle: "程序发生严重错误",
    aboutTitle: "关于",
    ok: "确定",
    cancel: "取消",
    clearThumbnailCacheConfirm: "确定要清空缩略图缓存吗？",
    clearThumbnailCacheDetail: "内存和磁盘中的缩略图缓存会被删除，之后会按需重新生成。",
    clearThumbnailCacheSuccess: "缩略图缓存已清空。",
    clearThumbnailCacheFailed: (reason) => `清空缩略图缓存失败：${reason}`,
    devLoadFailure: (url, seconds, reason) =>
      `无法加载开发页面：${url}\n`
      + `已等待 ${seconds} 秒。请确认 Vite 开发服务器已启动。\n${reason}`,
    menu: {
      file: "文件",
      addFolder: "添加图片文件夹...",
      clearThumbnailCache: "清空缩略图缓存",
      quit: "退出",
      edit: "编辑",
      view: "视图",
      reload: "重新加载",
      forceReload: "强制重新加载",
      actualSize: "实际大小",
      zoomIn: "放大",
      zoomOut: "缩小",
      toggleFullscreen: "切换全屏",
      developerTools: "开发者工具",
      window: "窗口",
      minimize: "最小化",
      closeWindow: "关闭窗口",
      help: "帮助",
      about: "关于 ASSIFT"
    }
  },
  "en-US": {
    appName: "A Simple Similar Image Finding Tool",
    selectFolderTitle: "Select image folder",
    saveArchiveTitle: "Save image archive",
    zipFilterName: "ZIP archive",
    startupFailureTitle: "Startup failed",
    unhandledErrorTitle: "Unhandled application error",
    fatalErrorTitle: "Fatal application error",
    aboutTitle: "About",
    ok: "OK",
    cancel: "Cancel",
    clearThumbnailCacheConfirm: "Clear all thumbnail cache?",
    clearThumbnailCacheDetail: "Thumbnail cache in memory and on disk will be deleted. Thumbnails will be re-generated when needed.",
    clearThumbnailCacheSuccess: "Thumbnail cache cleared.",
    clearThumbnailCacheFailed: (reason) => `Failed to clear thumbnail cache: ${reason}`,
    devLoadFailure: (url, seconds, reason) =>
      `Unable to load the development page: ${url}\n`
      + `Waited ${seconds} seconds. Check that the Vite development server is running.\n${reason}`,
    menu: {
      file: "File",
      addFolder: "Add image folder...",
      clearThumbnailCache: "Clear Thumbnail Cache",
      quit: "Quit",
      edit: "Edit",
      view: "View",
      reload: "Reload",
      forceReload: "Force Reload",
      actualSize: "Actual Size",
      zoomIn: "Zoom In",
      zoomOut: "Zoom Out",
      toggleFullscreen: "Toggle Full Screen",
      developerTools: "Developer Tools",
      window: "Window",
      minimize: "Minimize",
      closeWindow: "Close Window",
      help: "Help",
      about: "About ASSIFT"
    }
  }
}

export function getMainCopy(language) {
  return MAIN_COPY[language] || MAIN_COPY["en-US"]
}
