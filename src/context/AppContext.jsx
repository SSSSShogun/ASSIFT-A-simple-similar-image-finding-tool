import { createContext, useContext, useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { getFactor } from "../constants/autoSelectFactors"
import { METHOD_CONFIGS } from "../constants/methodConfigs"
import { DEFAULT_METHOD, SIMILARITY_METHODS } from "../constants/similarityMethods"

const AppStateContext = createContext(null)

// 取某参数的默认值集合
function buildParamDefaults(config) {
  const out = {}
    ; (config.params || []).forEach((p) => {
      out[p.key] = p.default
    })
  return out
}

// 由所有方法的 schema 生成初始配置
function buildInitialConfigs() {
  const out = {}
  Object.values(METHOD_CONFIGS).forEach((cfg) => {
    out[cfg.id] = buildParamDefaults(cfg)
  })
  return out
}

// 把后端图库元数据映射为前端图片模型；id 与结果显示保持一致（用相对路径）
function toImageModel(meta) {
  const version = `${meta.mtime}-${meta.size}`
  return {
    id: meta.path,
    path: meta.path,
    name: meta.name,
    size: meta.size,
    mtime: meta.mtime,
    url: `/api/files/image?path=${encodeURIComponent(meta.path)}&v=${encodeURIComponent(version)}`
  }
}

function signatureFor(list) {
  return list
    .map((image) => [image.path, image.size, image.mtime].join("\u0000"))
    .join("\u0001")
}

function isAbortError(error) {
  return error?.name === "AbortError"
}

function triggerBlobDownload(url) {
  const link = document.createElement("a")
  link.href = url
  link.download = "ASSIFT-selected-images.zip"
  document.body.appendChild(link)
  link.click()
  link.remove()
}

export function AppProvider({ children }) {
  const { t } = useTranslation()

  // 上方输入区：后端图库（用户手动添加的目录，仅本次运行保留）
  const [images, setImages] = useState([])
  const [libraryLoading, setLibraryLoading] = useState(false)
  const [roots, setRoots] = useState([])
  const [groups, setGroups] = useState([])
  const [selectedMap, setSelectedMap] = useState({})
  const [method, setMethod] = useState(DEFAULT_METHOD)
  const [overlay, setOverlay] = useState({ open: false, list: [], index: 0 })

  // 文件夹选择器遮罩
  const [dirSelecting, setDirSelecting] = useState(false)
  const [dirSelectError, setDirSelectError] = useState(null)

  // 相似性计算
  const [computing, setComputing] = useState(false)
  const [progress, setProgress] = useState({ done: 0, total: 0 })
  const [computeError, setComputeError] = useState(null)
  const [computeCompleteInfo, setComputeCompleteInfo] = useState(null)

  // 算法配置与自动选择
  const [methodConfig, setMethodConfig] = useState(buildInitialConfigs)
  const [methodConfigChanged, setMethodConfigChanged] = useState(null)
  const [autoSelectRunning, setAutoSelectRunning] = useState(false)
  const [autoSelectProgress, setAutoSelectProgress] = useState({ done: 0, total: 0 })
  const [autoSelectDims, setAutoSelectDims] = useState({})
  const [autoSelectResult, setAutoSelectResult] = useState(null)

  // 取消所选通知
  const [selectionCleared, setSelectionCleared] = useState(null)

  // 批处理：准备下载、接收/保存、逐项删除及最终摘要共用。
  const [batch, setBatch] = useState(null)

  const imagesRef = useRef([])
  const rootsRef = useRef([])
  const groupsRef = useRef([])
  const selectedMapRef = useRef({})
  const librarySignatureRef = useRef("")
  const libraryGenerationRef = useRef(0)
  const libraryRequestRef = useRef({ id: 0, controller: null })
  const rootsRequestRef = useRef({ id: 0, controller: null })

  const computeRunRef = useRef(0)
  const computeControllerRef = useRef(null)
  const computingRef = useRef(false)
  const autoSelectRunRef = useRef(0)
  const autoSelectControllerRef = useRef(null)
  const autoSelectRunningRef = useRef(false)
  const batchRunRef = useRef(0)
  const batchBusyRef = useRef(false)
  const batchControlRef = useRef(null)
  const pendingRefreshRef = useRef(false)
  const menuAddRootRef = useRef(null)

  const putImages = (next) => {
    imagesRef.current = next
    setImages(next)
  }

  const putRoots = (next) => {
    rootsRef.current = next
    setRoots(next)
  }

  const putGroups = (next) => {
    groupsRef.current = next
    setGroups(next)
  }

  const putSelection = (next) => {
    selectedMapRef.current = next
    setSelectedMap(next)
  }

  const setGroupsAndClearSelection = (nextGroups) => {
    putGroups(nextGroups)
    putSelection({})
  }

  const cancelAutoForLibraryChange = () => {
    autoSelectRunRef.current += 1
    autoSelectControllerRef.current?.abort()
    autoSelectControllerRef.current = null
    autoSelectRunningRef.current = false
    setAutoSelectRunning(false)
    setAutoSelectProgress({ done: 0, total: 0 })
    setAutoSelectDims({})
  }

  const invalidateDerivedForLibrary = () => {
    computeRunRef.current += 1
    computeControllerRef.current?.abort()
    computeControllerRef.current = null
    computingRef.current = false
    setComputing(false)
    setProgress({ done: 0, total: 0 })
    setComputeError(null)
    cancelAutoForLibraryChange()
    libraryGenerationRef.current += 1
    setOverlay({ open: false, list: [], index: 0 })
    setGroupsAndClearSelection([])
  }

  // 每次读取递增请求编号。新请求会取消旧请求；旧响应即使在取消边界返回也不能写状态。
  const loadFiles = async () => {
    const requestId = ++libraryRequestRef.current.id
    libraryRequestRef.current.controller?.abort()
    const controller = new AbortController()
    libraryRequestRef.current.controller = controller
    setLibraryLoading(true)
    try {
      const res = await fetch("/api/files", {
        signal: controller.signal,
        cache: "no-store"
      })
      if (!res.ok) throw new Error(`files-${res.status}`)
      const list = await res.json()
      if (requestId !== libraryRequestRef.current.id || controller.signal.aborted) {
        return { ok: false, stale: true }
      }
      const arr = Array.isArray(list) ? list : []
      const nextImages = arr.map(toImageModel)
      const nextSignature = signatureFor(nextImages)
      const changed = nextSignature !== librarySignatureRef.current
      librarySignatureRef.current = nextSignature
      putImages(nextImages)
      if (changed) invalidateDerivedForLibrary()

      return { ok: true }
    } catch (error) {
      if (isAbortError(error) || requestId !== libraryRequestRef.current.id) {
        return { ok: false, stale: true }
      }
      return { ok: false, error: "ctx-2" }
    } finally {
      if (requestId === libraryRequestRef.current.id) setLibraryLoading(false)
    }
  }

  const refreshRoots = async () => {
    const requestId = ++rootsRequestRef.current.id
    rootsRequestRef.current.controller?.abort()
    const controller = new AbortController()
    rootsRequestRef.current.controller = controller
    try {
      const res = await fetch("/api/roots", {
        signal: controller.signal,
        cache: "no-store"
      })
      if (!res.ok) return { ok: false }
      const list = await res.json()
      if (requestId !== rootsRequestRef.current.id || controller.signal.aborted) {
        return { ok: false, stale: true }
      }
      putRoots(Array.isArray(list) ? list : [])
      return { ok: true }
    } catch (error) {
      if (isAbortError(error)) return { ok: false, stale: true }
      return { ok: false }
    }
  }

  const replaceRootsFromResponse = (list) => {
    rootsRequestRef.current.id += 1
    rootsRequestRef.current.controller?.abort()
    rootsRequestRef.current.controller = null
    putRoots(Array.isArray(list) ? list : [])
  }

  // 关闭选择器遮罩
  const closeDirSelect = () => {
    setDirSelectError(null)
    setDirSelecting(false)
  }

  // 运行时添加目录：打开原生选择器；成功/取消自动关闭遮罩，错误则展示信息
  const addRoot = async () => {
    if (dirSelecting) return { ok: false, busy: true }
    setDirSelecting(true)
    setDirSelectError(null)
    try {
      const res = await fetch("/api/dirs/add", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: t("native-1") })
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        const reason = t(data?.error) || t("ctx-1")
        setDirSelectError(reason)
        return { ok: false, reason }
      }
      const data = await res.json()
      if (data?.cancelled) {
        setDirSelecting(false)
        return { ok: false, cancelled: true }
      }
      replaceRootsFromResponse(data?.roots)
      setDirSelecting(false)
      await loadFiles()
      return { ok: true, roots: rootsRef.current }
    } catch {
      setDirSelectError(t("ctx-2"))
      return { ok: false, reason: t("ctx-2") }
    }
  }
  menuAddRootRef.current = addRoot

  // 移除运行时添加的目录
  const removeRoot = async (path) => {
    try {
      const res = await fetch("/api/dirs/remove", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path })
      })
      if (!res.ok) return { ok: false }
      const data = await res.json()
      replaceRootsFromResponse(data?.roots)
      await loadFiles()
      return { ok: true }
    } catch {
      return { ok: false }
    }
  }

  const openOverlay = (list, index) => {
    if (!list || list.length === 0) return
    setOverlay({ open: true, list, index: index ?? 0 })
  }

  const closeOverlay = () => {
    setOverlay((prev) => ({ ...prev, open: false }))
  }

  const getMethodConfig = (methodId) => methodConfig[methodId] || {}

  const setParamConfig = (methodId, key, value) => {
    setMethodConfig((prev) => ({
      ...prev,
      [methodId]: { ...(prev[methodId] || {}), [key]: value }
    }))
  }

  const resetParamConfig = (methodId) => {
    setMethodConfig((prev) => ({
      ...prev,
      [methodId]: buildParamDefaults(METHOD_CONFIGS[methodId] || {})
    }))
  }

  const toggleImageInGroup = (groupIndex, imagePath) => {
    const group = groupsRef.current[groupIndex]
    if (!group) return
    const nextAll = { ...selectedMapRef.current }
    const cur = nextAll[groupIndex] || {}
    const groupSel = { ...cur }
    const selectedCount = group.items.filter((it) => groupSel[it.id]).length

    // 同组不能全选
    if (!groupSel[imagePath] && group.items.length > 1) {
      const willSelectAll = selectedCount + 1 === group.items.length
      if (willSelectAll) return
    }
    if (nextAll[groupIndex]?.[imagePath]) delete nextAll[groupIndex][imagePath]
    else nextAll[groupIndex] = { ...cur, [imagePath]: true }
    if (Object.keys(nextAll[groupIndex] || {}).length === 0) delete nextAll[groupIndex]
    putSelection(nextAll)
  }

  const clearSelection = () => {
    putSelection({})
    setSelectionCleared({ result: "info", info: "clearSelection-1" })
  }

  const hasSelection = () =>
    Object.values(selectedMap).some((sel) => sel && Object.keys(sel).length > 0)

  const collectSelectedPaths = () => {
    const paths = []
    Object.values(selectedMap).forEach((sel) => {
      if (!sel) return
      Object.keys(sel).forEach((itemPath) => paths.push(itemPath))
    })
    return paths
  }

  // ---- 相似性计算 ----
  const cancelCompute = () => {
    computeRunRef.current += 1
    computeControllerRef.current?.abort()
    computeControllerRef.current = null
    computingRef.current = false
    setComputing(false)
    setProgress({ done: 0, total: 0 })
    setComputeError(null)
    setComputeCompleteInfo({ result: "info", info: "computeCompleteInfo-2" })
  }

  const computeSimilarity = async () => {
    if (computingRef.current || imagesRef.current.length === 0 || !method) return
    computeControllerRef.current?.abort()
    const runId = ++computeRunRef.current
    const controller = new AbortController()
    computeControllerRef.current = controller
    computingRef.current = true
    const snapshotImages = [...imagesRef.current]
    const generation = libraryGenerationRef.current
    setComputeError(null)
    setProgress({ done: 0, total: snapshotImages.length })
    setComputing(true)
    try {
      const res = await fetch("/api/similarity", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          method,
          paths: snapshotImages.map((img) => img.path),
          params: methodConfig[method] || {}
        })
      })
      if (!res.ok || !res.body) throw new Error(`similarity-${res.status}`)
      if (runId !== computeRunRef.current || generation !== libraryGenerationRef.current) {
        controller.abort()
        return
      }

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      let completed = false
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (runId !== computeRunRef.current || generation !== libraryGenerationRef.current) {
          controller.abort()
          return
        }
        buffer += decoder.decode(value, { stream: true })
        let separator
        while ((separator = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, separator)
          buffer = buffer.slice(separator + 2)
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data:")) continue
            let event
            try {
              event = JSON.parse(line.slice(5).trim())
            } catch {
              continue
            }
            if (runId !== computeRunRef.current) return
            if (event.kind === "progress") {
              setProgress({ done: event.done, total: event.total })
            } else if (event.kind === "error") {
              throw new Error(event.error || t("ctx-2"))
            } else if (event.kind === "done") {
              if (generation !== libraryGenerationRef.current) return
              completed = true
              setGroupsAndClearSelection(Array.isArray(event.groups) ? event.groups : [])
              setComputeCompleteInfo({ result: "success", info: "computeCompleteInfo-1" })
            }
          }
        }
      }
      if (!completed) throw new Error(t("ctx-2"))
    } catch (error) {
      if (!isAbortError(error) && runId === computeRunRef.current) {
        setComputeError(String(error?.message || t("ctx-2")))
      }
    } finally {
      if (runId === computeRunRef.current) {
        computeControllerRef.current = null
        computingRef.current = false
        setComputing(false)
        setProgress({ done: 0, total: 0 })
      }
    }
  }

  // ---- 自动选择 ----
  const compareByFactors = (factors) => {
    const defs = factors.map((f) => ({
      ...getFactor(f.key),
      asc: !!f.asc
    }))
    return (a, b) => {
      for (const d of defs) {
        const va = d.getValue(a)
        const vb = d.getValue(b)
        if (va === vb) continue
        return (va < vb ? -1 : 1) * (d.asc ? 1 : -1)
      }
      return String(a.name || "").localeCompare(String(b.name || ""))
    }
  }

  const cancelAutoSelect = () => {
    autoSelectRunRef.current += 1
    autoSelectControllerRef.current?.abort()
    autoSelectControllerRef.current = null
    autoSelectRunningRef.current = false
    setAutoSelectRunning(false)
    setAutoSelectProgress({ done: 0, total: 0 })
    setAutoSelectResult({ result: "info", info: "autoSelectResult-2" })
  }

  const runAutoSelect = async (factors) => {
    if (autoSelectRunningRef.current || groupsRef.current.length === 0 || factors.length === 0) {
      return
    }
    const runId = ++autoSelectRunRef.current
    const controller = new AbortController()
    autoSelectControllerRef.current = controller
    autoSelectRunningRef.current = true
    const snapshotGroups = [...groupsRef.current]
    const snapshotImages = [...imagesRef.current]
    const generation = libraryGenerationRef.current
    const isCurrent = () =>
      runId === autoSelectRunRef.current && generation === libraryGenerationRef.current
    setAutoSelectProgress({ done: 0, total: snapshotGroups.length })
    setAutoSelectRunning(true)

    try {
      const paths = []
      for (const group of snapshotGroups) for (const it of group.items) paths.push(it.path)
      let dims = {}
      try {
        const res = await fetch("/api/files/dimensions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({ paths })
        })
        if (res.ok) dims = (await res.json())?.dims || {}
      } catch (error) {
        if (isAbortError(error)) return
      }
      if (!isCurrent()) return
      setAutoSelectDims(dims)

      const enriched = new Map()
      for (const img of snapshotImages) {
        const d = dims[img.path] || {}
        enriched.set(img.path, {
          name: img.name,
          size: img.size,
          mtime: img.mtime,
          product: d.product ?? 0
        })
      }

      const comparator = compareByFactors(factors)
      const nextSelection = {}
      let done = 0
      for (let gi = 0; gi < snapshotGroups.length; gi += 1) {
        if (!isCurrent() || controller.signal.aborted) return
        const group = snapshotGroups[gi]
        if (group.items.length >= 2) {
          const sorted = [...group.items].sort((x, y) =>
            comparator(enriched.get(x.path) || {}, enriched.get(y.path) || {})
          )
          const keep = sorted[0].path
          const sel = {}
          for (const it of group.items) {
            if (it.path !== keep) sel[it.path] = true
          }
          if (Object.keys(sel).length > 0) nextSelection[gi] = sel
        }
        done += 1
        setAutoSelectProgress({ done, total: snapshotGroups.length })
        await new Promise((resolve) => setTimeout(resolve, 0))
      }

      if (isCurrent() && !controller.signal.aborted) putSelection(nextSelection)
      setAutoSelectResult({ result: "success", info: "autoSelectResult-1" })

    } finally {
      if (runId === autoSelectRunRef.current) {
        autoSelectControllerRef.current = null
        autoSelectRunningRef.current = false
        setAutoSelectRunning(false)
        setAutoSelectProgress({ done: 0, total: 0 })
      }
    }
  }

  // ---- 批处理：取消只阻止尚未开始的项；已经发出的删除请求等待真实响应。 ----
  const clearBatch = () => {
    if (!batchBusyRef.current) setBatch(null)
  }

  const cancelBatch = () => {
    const control = batchControlRef.current
    if (!control) return
    if (control.type === "delete") {
      control.cancelRequested = true
    } else if (control.type === "download" && control.phase === "fetching") {
      control.controller.abort()
    } else {
      return
    }
    setBatch((prev) =>
      prev && prev.phase === "running"
        ? { ...prev, phase: "cancelling" }
        : prev
    )
  }

  const applyConfirmedRemovals = (removedPaths, previousGroups, previousSelection) => {
    const removed = new Set(removedPaths)
    if (removed.size === 0) return
    const nextImages = imagesRef.current.filter((img) => !removed.has(img.id))
    putImages(nextImages)
    librarySignatureRef.current = signatureFor(nextImages)

    const oldIndexById = new Map(previousGroups.map((group, index) => [group.id, index]))
    const nextGroups = previousGroups
      .map((group) => ({
        ...group,
        items: group.items.filter((item) => !removed.has(item.id))
      }))
      .filter((group) => group.items.length >= 2)
    const nextSelection = {}
    nextGroups.forEach((group, newIndex) => {
      const groupSelection = previousSelection[oldIndexById.get(group.id)] || {}
      const kept = {}
      for (const [itemPath, selected] of Object.entries(groupSelection)) {
        if (selected && !removed.has(itemPath)) kept[itemPath] = true
      }
      if (Object.keys(kept).length > 0) nextSelection[newIndex] = kept
    })
    putGroups(nextGroups)
    putSelection(nextSelection)
  }

  const deleteSelected = async () => {
    if (batchBusyRef.current) return
    const paths = collectSelectedPaths()
    if (paths.length === 0) return
    const runId = ++batchRunRef.current
    const control = { type: "delete", cancelRequested: false }
    batchControlRef.current = control
    batchBusyRef.current = true
    const previousGroups = groupsRef.current
    const previousSelection = selectedMapRef.current
    let succeeded = 0
    let failed = 0
    let skipped = 0
    let firstFailure = null
    const confirmed = []
    setBatch({
      type: "delete",
      phase: "running",
      total: paths.length,
      completed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0
    })

    try {
      for (let index = 0; index < paths.length; index += 1) {
        if (control.cancelRequested) {
          skipped = paths.length - index
          break
        }
        const itemPath = paths[index]
        try {
          const res = await fetch("/api/files", {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path: itemPath })
          })
          const data = await res.json().catch(() => ({}))
          if (res.ok) {
            succeeded += 1
            confirmed.push(itemPath)
          } else {
            failed += 1
            if (!firstFailure) {
              firstFailure = {
                error: typeof data?.error === "string" ? data.error : "ctx-2",
                detail: typeof data?.detail === "string" ? data.detail : ""
              }
            }
          }
        } catch {
          failed += 1
          if (!firstFailure) firstFailure = { error: "ctx-2", detail: "" }
        }
        if (runId === batchRunRef.current) {
          setBatch({
            type: "delete",
            phase: control.cancelRequested ? "cancelling" : "running",
            total: paths.length,
            completed: index + 1,
            succeeded,
            failed,
            skipped: 0
          })
        }
      }

      applyConfirmedRemovals(confirmed, previousGroups, previousSelection)
      if (runId !== batchRunRef.current) return
      const status = failed > 0 && succeeded === 0 && skipped === 0
        ? "error"
        : failed > 0 || skipped > 0
          ? "partial"
          : succeeded > 0
            ? "success"
            : "cancelled"
      setBatch({
        type: "delete",
        phase: "done",
        status,
        total: paths.length,
        completed: succeeded + failed,
        succeeded,
        failed,
        skipped,
        error: firstFailure?.error || "",
        detail: firstFailure?.detail || ""
      })
    } finally {
      if (runId === batchRunRef.current) {
        batchControlRef.current = null
        batchBusyRef.current = false
        if (pendingRefreshRef.current) {
          pendingRefreshRef.current = false
          loadFiles()
        }
      }
    }
  }

  // ---- 下载：先流式接收 ZIP 并报告进度；桌面端继续报告保存完成、取消或失败。 ----
  const downloadSelected = async () => {
    if (batchBusyRef.current) return
    const paths = collectSelectedPaths()
    if (paths.length === 0) return
    const runId = ++batchRunRef.current
    const controller = new AbortController()
    const control = { type: "download", controller, phase: "fetching" }
    batchControlRef.current = control
    batchBusyRef.current = true
    const query = paths.map((itemPath) => `paths=${encodeURIComponent(itemPath)}`).join("&")
    let objectUrl = ""
    let removeNativeListener = null

    try {
      setBatch({
        type: "download",
        phase: "running",
        stage: "fetching",
        completed: 0,
        total: paths.length,
        bytes: 0,
        totalBytes: 0
      })
      const res = await fetch(`/api/files/download?${query}`, { signal: controller.signal })
      if (!res.ok || !res.body) throw new Error(`download-${res.status}`)
      const expectedBytes = Number(res.headers.get("content-length")) || 0
      const reader = res.body.getReader()
      const chunks = []
      let received = 0
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (runId !== batchRunRef.current) return
        chunks.push(value)
        received += value.byteLength
        setBatch({
          type: "download",
          phase: "running",
          stage: "fetching",
          completed: 0,
          total: paths.length,
          bytes: received,
          totalBytes: expectedBytes
        })
      }
      if (runId !== batchRunRef.current) return
      control.phase = "saving"
      objectUrl = URL.createObjectURL(new Blob(chunks, { type: "application/zip" }))
      const desktop = window.desktop
      if (typeof desktop?.onDownloadEvent === "function") {
        setBatch({
          type: "download",
          phase: "running",
          stage: "saving",
          completed: paths.length,
          total: paths.length,
          bytes: received,
          totalBytes: expectedBytes || received
        })
        const nativeOutcome = await new Promise((resolve, reject) => {
          let settled = false
          const timeout = setTimeout(() => {
            settle({ reject: new Error("download-timeout") })
          }, 10 * 60 * 1000)
          removeNativeListener = typeof desktop.offDownloadEvent === "function"
            ? () => desktop.offDownloadEvent(onEvent)
            : null
          function settle(result) {
            if (settled) return
            settled = true
            clearTimeout(timeout)
            removeNativeListener?.()
            if (result.reject) reject(result.reject)
            else resolve(result.value)
          }
          function onEvent(event) {
            if (settled || !event) return
            if (event.state === "started" || event.state === "updated") {
              if (runId === batchRunRef.current) {
                setBatch({
                  type: "download",
                  phase: "running",
                  stage: "saving",
                  completed: paths.length,
                  total: paths.length,
                  bytes: Number(event.receivedBytes) || received,
                  totalBytes: Number(event.totalBytes) || expectedBytes || received
                })
              }
            } else if (event.state === "done") {
              settle({ value: event })
            }
          }
          if (removeNativeListener) desktop.onDownloadEvent(onEvent)
          else removeNativeListener = desktop.onDownloadEvent(onEvent)
          triggerBlobDownload(objectUrl)
        })
        URL.revokeObjectURL(objectUrl)
        objectUrl = ""
        if (runId !== batchRunRef.current) return
        if (nativeOutcome.outcome === "completed") {
          setBatch({
            type: "download",
            phase: "done",
            status: "success",
            total: paths.length,
            bytes: received,
            totalBytes: received
          })
        } else if (nativeOutcome.outcome === "cancelled") {
          setBatch({
            type: "download",
            phase: "done",
            status: "cancelled",
            total: paths.length,
            bytes: received,
            totalBytes: received
          })
        } else {
          setBatch({
            type: "download",
            phase: "done",
            status: "error",
            reason: "ctx-2",
            total: paths.length,
            bytes: received,
            totalBytes: received
          })
        }
      } else {
        triggerBlobDownload(objectUrl)
        setTimeout(() => URL.revokeObjectURL(objectUrl), 60000)
        objectUrl = ""
        setBatch({
          type: "download",
          phase: "done",
          status: "success",
          total: paths.length,
          bytes: received,
          totalBytes: received
        })
      }
    } catch (error) {
      if (objectUrl) URL.revokeObjectURL(objectUrl)
      removeNativeListener?.()
      if (runId !== batchRunRef.current) return
      if (isAbortError(error) || control.cancelRequested) {
        setBatch({ type: "download", phase: "done", status: "cancelled", total: paths.length })
      } else {
        setBatch({
          type: "download",
          phase: "done",
          status: "error",
          reason: "ctx-2",
          total: paths.length
        })
      }
    } finally {
      if (runId === batchRunRef.current) {
        batchControlRef.current = null
        batchBusyRef.current = false
        if (pendingRefreshRef.current) {
          pendingRefreshRef.current = false
          loadFiles()
        }
      }
    }
  }

  const resetGroups = () => {
    cancelCompute()
    setGroupsAndClearSelection([])
  }

  const disposeRuntimeRequests = () => {
    libraryRequestRef.current.id += 1
    libraryRequestRef.current.controller?.abort()
    rootsRequestRef.current.id += 1
    rootsRequestRef.current.controller?.abort()
    computeRunRef.current += 1
    computeControllerRef.current?.abort()
    autoSelectRunRef.current += 1
    autoSelectControllerRef.current?.abort()
  }

  // 挂载时采集初始状态并订阅变更。EventSource 断线重连后主动补一次刷新。
  useEffect(() => {
    let disposed = false
    let refreshTimer = null
    let connectionLost = false
    const scheduleLibraryRefresh = () => {
      if (refreshTimer || disposed) return
      refreshTimer = setTimeout(() => {
        refreshTimer = null
        if (disposed) return
        if (batchBusyRef.current) {
          pendingRefreshRef.current = true
          return
        }
        loadFiles()
      }, 180)
    }

    refreshRoots()
    loadFiles()
    const removeMenuListener = window.desktop?.onMenuAction?.((action) => {
      if (action === "add-folder") menuAddRootRef.current?.()
    })
    const events = new EventSource("/api/events")
    events.onopen = () => {
      if (connectionLost) {
        connectionLost = false
        refreshRoots()
        scheduleLibraryRefresh()
      }
    }
    events.onerror = () => {
      connectionLost = true
    }
    events.onmessage = (message) => {
      let event
      try {
        event = JSON.parse(message.data)
      } catch {
        return
      }
      if (event.kind !== "library-changed") return
      if (event.cause === "root-added" || event.cause === "root-removed") refreshRoots()
      scheduleLibraryRefresh()
    }

    return () => {
      disposed = true
      if (refreshTimer) clearTimeout(refreshTimer)
      removeMenuListener?.()
      events.close()
      disposeRuntimeRequests()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const value = {
    images,
    libraryLoading,
    loadFiles,
    groups,
    selectedMap,
    toggleImageInGroup,
    clearSelection,
    deleteSelected,
    hasSelection,
    method,
    setMethod,
    SIMILARITY_METHODS,
    computeSimilarity,
    cancelCompute,
    downloadSelected,
    computing,
    progress,
    computeError,
    clearComputeError: () => setComputeError(null),
    batch,
    clearBatch,
    cancelBatch,
    methodConfig,
    getMethodConfig,
    setParamConfig,
    resetParamConfig,
    overlay,
    openOverlay,
    closeOverlay,
    resetGroups,
    autoSelectRunning,
    autoSelectProgress,
    autoSelectDims,
    runAutoSelect,
    cancelAutoSelect,
    autoSelectResult,
    setAutoSelectResult,
    roots,
    addRoot,
    removeRoot,
    refreshRoots,
    dirSelecting,
    dirSelectError,
    closeDirSelect,
    selectionCleared,
    setSelectionCleared,
    methodConfigChanged,
    setMethodConfigChanged,
    computeCompleteInfo,
    setComputeCompleteInfo
  }

  return (
    <AppStateContext.Provider value={value}>
      {children}
    </AppStateContext.Provider>
  )
}

export function useApp() {
  const ctx = useContext(AppStateContext)
  if (!ctx) throw new Error("useApp must be used within AppProvider")
  return ctx
}
