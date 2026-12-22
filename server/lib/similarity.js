import { computeHashes } from "./hash-pool.js"
import { getImageFile, getImageVersionAsync } from "./library.js"
import { pHashCacheKey } from "./phash.js"

function imageUrl(meta) {
  const version = `${meta.mtime}-${meta.size}`
  return `/api/files/image?path=${encodeURIComponent(meta.path)}&v=${encodeURIComponent(version)}`
}

// 把一个图片相对路径元数据补齐为前端展示需要的 item 结构
function toItem(meta) {
  return {
    id: meta.path,
    path: meta.path,
    name: meta.name,
    size: meta.size,
    mtime: meta.mtime,
    url: imageUrl(meta)
  }
}

// 汉明距离
export function hammingDistance(a, b) {
  if (a.length !== b.length) {
    throw new Error("两个哈希长度不一致，无法比较")
  }
  let dist = 0
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) dist += 1
  }
  return dist
}

// 并查集
class UnionFind {
  constructor(n) {
    this.parent = Array.from({ length: n }, (_, i) => i)
    this.rank = new Array(n).fill(0)
  }
  find(x) {
    if (this.parent[x] !== x) this.parent[x] = this.find(this.parent[x])
    return this.parent[x]
  }
  union(x, y) {
    const rx = this.find(x)
    const ry = this.find(y)
    if (rx === ry) return
    if (this.rank[rx] < this.rank[ry]) this.parent[rx] = ry
    else if (this.rank[rx] > this.rank[ry]) this.parent[ry] = rx
    else {
      this.parent[ry] = rx
      this.rank[rx] += 1
    }
  }
}

// pHash 分组：全部图片算位串 - 两两汉明距离 ≤ 阈值 - 并查集
async function getCachedPHash(meta, hashCache, sampleSize, dctBlock) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const version = await getImageVersionAsync(meta.path)
    if (!version) return null
    const key = pHashCacheKey(version.fileKey, sampleSize, dctBlock)
    let cached
    try {
      cached = await hashCache.get(key)
    } catch (error) {
      console.warn("[phash-cache] lookup failed:", error?.message || error)
      return { key, fileKey: version.fileKey }
    }
    if (!cached || typeof cached.hash !== "string") {
      return { key, fileKey: version.fileKey }
    }
    const current = await getImageVersionAsync(meta.path)
    if (current?.fileKey === version.fileKey) {
      return { key, fileKey: version.fileKey, hash: cached.hash }
    }
  }
  return null
}

async function storeComputedPHashes(
  computed,
  contexts,
  hashCache,
  shouldAbort
) {
  for (const item of computed) {
    if (shouldAbort?.()) return
    const context = contexts.get(item.meta)
    if (!context) continue
    const current = await getImageVersionAsync(item.meta.path)
    if (!current || current.fileKey !== context.fileKey) continue
    try {
      await hashCache.put(context.key, item.hash)
    } catch (error) {
      console.warn("[phash-cache] store failed:", error?.message || error)
    }
  }
}

async function computePHashGroups(
  metas,
  params,
  { onProgress, shouldAbort, hashCache } = {}
) {
  const sampleSize = Number(params.sampleSize) || 32
  const dctBlock = Number(params.dctBlock) || 8
  const thresholdPct = Number(params.threshold) || 5
  const bits = dctBlock * dctBlock
  const thresholdBits = Math.max(1, Math.round((thresholdPct / 100) * bits))

  // 收集所有可读取的图片
  const candidates = []
  for (const meta of metas) {
    const abs = getImageFile(meta.path)
    if (abs) candidates.push({ abs, meta })
  }
  const total = candidates.length
  const hashByMeta = new Map()

  if (hashCache) {
    const ports = []
    const contexts = new Map()
    let cacheHits = 0
    for (const candidate of candidates) {
      if (shouldAbort?.()) break
      const cached = await getCachedPHash(
        candidate.meta,
        hashCache,
        sampleSize,
        dctBlock
      )
      if (cached?.hash !== undefined) {
        hashByMeta.set(candidate.meta, cached.hash)
        cacheHits += 1
        onProgress?.(cacheHits, total)
      } else {
        ports.push(candidate)
        if (cached) {
          contexts.set(candidate.meta, {
            key: cached.key,
            fileKey: cached.fileKey
          })
        }
      }
    }
    if (ports.length > 0 && !shouldAbort?.()) {
      const computed = await computeHashes(ports, {
        sampleSize,
        dctBlock,
        onProgress: (done) => onProgress?.(cacheHits + done, total),
        shouldAbort
      })
      for (const item of computed) hashByMeta.set(item.meta, item.hash)
      await storeComputedPHashes(computed, contexts, hashCache, shouldAbort)
    }
  } else {
    const computed = await computeHashes(candidates, {
      sampleSize,
      dctBlock,
      onProgress,
      shouldAbort
    })
    for (const item of computed) hashByMeta.set(item.meta, item.hash)
  }

  // 按输入顺序汇总，使缓存冷热两种情况的组顺序保持一致。
  const items = []
  for (const candidate of candidates) {
    if (!hashByMeta.has(candidate.meta)) continue
    items.push({ meta: candidate.meta, hash: hashByMeta.get(candidate.meta) })
  }

  if (items.length < 2) return { groups: [] }

  // 并查集
  const n = items.length
  const uf = new UnionFind(n)
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      if (hammingDistance(items[i].hash, items[j].hash) <= thresholdBits) {
        uf.union(i, j)
      }
    }
  }

  // 按根聚拢
  const buckets = new Map()
  for (let i = 0; i < n; i += 1) {
    const root = uf.find(i)
    if (!buckets.has(root)) buckets.set(root, [])
    buckets.get(root).push(items[i].meta)
  }

  const groups = []
  let groupNo = 0
  for (const [, groupMetas] of buckets) {
    if (groupMetas.length < 2) continue // 单张图片不计为相似组
    groupNo += 1
    groups.push({
      id: `group-${groupNo}`,
      items: groupMetas.map(toItem)
    })
  }
  return { groups }
}

/**
 * 按方法分派相似性计算。
 * @param {string} method 'phash' | 其他
 * @param {Array<{path:string,name:string}>} metas 图片相对路径元数据
 * @param {object} params 算法参数
 * @param {object} hooks.onProgress (done,total) 进度回调
 * @param {function} hooks.shouldAbort 中断检查（返回 true 停止）
 * @param {object} hooks.hashCache 可选 pHash 缓存（提供 get/put）
 */
export async function computeSimilarity(method, metas, params, hooks = {}) {
  if (method === "phash") {
    return computePHashGroups(metas, params || {}, hooks)
  }
  // 其余方法暂未实现
  return { groups: [] }
}
