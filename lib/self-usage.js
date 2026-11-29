/**
 * quota-watch — 自建实时用量账本。
 *
 * 第三方账本（lib/usage.js 读的那个）可能停写，所以本插件自己监听会话事件记账：
 * index.js 在 session/event 里拿到 assistant/message 的 usage 后调用 recorder.record()。
 * 内存同步累加，去抖后原子落盘；任何记账 / 落盘失败都只吞掉，绝不影响会话主循环。
 *
 * store 文件格式（storePath，JSON）：
 *   { "v": 1, "days": { "2026-11-28": { "deepseek-official": { "deepseek-v4.1-flash": {
 *     "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0, "calls": 0 } } } } }
 *   - 日期键是本地时区的自然日，按每条记录的 at 归日
 *   - days → provider → model 三层；token 字段和 calls 都是有限数字，缺字段 / 非数字按 0
 *   - 只保留今天在内最近 retentionDays 个自然日，过期日期在落盘时丢弃
 *   - v 目前恒为 1；读取时不校验 v，只按结构规整
 * 落盘：先写 storePath.<pid>.<序号>.tmp 再 rename（原子）；所有读盘 / 落盘串成一条队列，
 * 保证同一个文件不会被并发写。读文件失败 / 损坏一律当作空账本。
 */
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { summarizeDays } from './usage.js'

export const DEFAULT_STORE_PATH = path.join(os.homedir(), '.dsh', 'quota-watch', 'usage.json')

const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
const DAY_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/
// 这些键名写进普通对象会改写原型链；provider / model 名来自外部事件，直接拒绝
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function toEpoch(now) {
  return now instanceof Date ? now.getTime() : now
}

function toCount(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function dayKey(date) {
  const p = (x) => String(x).padStart(2, '0')
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`
}

function emptyModel() {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 0 }
}

/** 取 parent[key] 这一层；不是对象就新建。键名不安全时返回 null（调用方跳过）。 */
function slot(parent, key, create) {
  if (typeof key !== 'string' || UNSAFE_KEYS.has(key)) return null
  let node = Object.hasOwn(parent, key) ? parent[key] : undefined
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    node = create()
    parent[key] = node
  }
  return node
}

/** 把任意 JSON 解析结果规整成 store 的 days 结构；不合形的层级整支丢弃。 */
function sanitizeDays(input) {
  const out = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out
  for (const [date, providers] of Object.entries(input)) {
    if (!DAY_KEY_PATTERN.test(date) || !providers || typeof providers !== 'object') continue
    const day = slot(out, date, () => ({}))
    for (const [provider, models] of Object.entries(providers)) {
      if (!models || typeof models !== 'object') continue
      const cleanModels = slot(day, provider, () => ({}))
      if (!cleanModels) continue
      for (const [model, counts] of Object.entries(models)) {
        if (!counts || typeof counts !== 'object') continue
        const entry = slot(cleanModels, model, emptyModel)
        if (!entry) continue
        for (const field of TOKEN_FIELDS) entry[field] = toCount(counts[field])
        entry.calls = toCount(counts.calls)
      }
    }
  }
  // 清掉空壳：全 0 的模型条目、空 provider、空日期都不算“有数据”，免得带偏 since
  for (const [date, providers] of Object.entries(out)) {
    for (const [provider, models] of Object.entries(providers)) {
      for (const [model, entry] of Object.entries(models)) {
        if (entry.calls === 0 && TOKEN_FIELDS.every((field) => entry[field] === 0)) delete models[model]
      }
      if (Object.keys(models).length === 0) delete providers[provider]
    }
    if (Object.keys(providers).length === 0) delete out[date]
  }
  return out
}

/** 读出 store 文件里的 days 并规整；文件不存在 / 损坏 / 结构不对一律当作空账本。 */
async function readDays(storePath) {
  try {
    const parsed = JSON.parse(await readFile(storePath, 'utf8'))
    return sanitizeDays(parsed && parsed.days)
  } catch {
    return {}
  }
}

/**
 * 读自建账本并汇总。结构与 lib/usage.js 的 readUsageSummary 完全同构
 * （ok / today / todayHitRate / week / weekHitRate / days），另多一个 since。
 * 读文件失败 / 损坏：当作空账本（全 0、命中率 null），不抛，ok 仍为 true。
 *
 * fallbackDays：第三方账本的原始 days。只用来补自建账本里不存在的日期，
 * 已有日期一律以自建为准——避免同一批调用被两边各算一次。
 */
export async function readSelfUsage({ storePath = DEFAULT_STORE_PATH, now = Date.now(), fallbackDays = null } = {}) {
  const days = await readDays(storePath)
  const merged = { ...days }
  if (fallbackDays && typeof fallbackDays === 'object') {
    for (const [date, value] of Object.entries(fallbackDays)) {
      if (DAY_KEY_PATTERN.test(date) && !Object.hasOwn(merged, date)) merged[date] = value
    }
  }
  const keys = Object.keys(days).sort()
  return { ok: true, ...summarizeDays(merged, now), since: keys.length > 0 ? keys[0] : null }
}

/**
 * 创建记账器。
 *   recorder.record({ provider, model, usage, at })  同步内存累加 + 去抖落盘；provider 为空 / usage 缺失直接忽略
 *   recorder.flush()                                立即落盘，返回 Promise<boolean>（写成功 true）；永不 reject
 *   recorder.dispose()                              flush 后停止定时器；之后 record 一律忽略
 */
export function createUsageRecorder({ storePath = DEFAULT_STORE_PATH, flushDelayMs = 2000, retentionDays = 30, now = Date.now } = {}) {
  /** 内存态：启动时读出的旧数据 + 之后记的增量，落盘时整个写回 */
  let days = {}
  let timer = null
  let disposed = false
  let warned = false
  let seq = 0
  /** 数据版本 / 已落盘版本：不相等才需要写，避免落盘期间的增量被误标为已写 */
  let version = 0
  let saved = 0
  /** 串行队列：读盘、落盘都挂在它后面，保证不并发写同一个文件。队列本身永不 reject。 */
  let queue = loadStore()

  function warn(error) {
    if (warned) return
    warned = true
    try {
      console.warn('[quota-watch] self usage ledger skipped:', errorText(error))
    } catch {
      // warn 本身失败也不外抛
    }
  }

  /** 只保留今天在内最近 retentionDays 个自然日 */
  function prune() {
    const cutoff = new Date(toEpoch(now()))
    cutoff.setDate(cutoff.getDate() - retentionDays)
    const limit = dayKey(cutoff)
    for (const key of Object.keys(days)) {
      // 截止日当天也丢：保留的正好是今天在内 retentionDays 个自然日
      if (key <= limit) delete days[key]
    }
  }

  /** 首次：读出已有账本做底。永不 reject。 */
  function loadStore() {
    return readDays(storePath).then((loaded) => {
      for (const [date, providers] of Object.entries(loaded)) {
        for (const [provider, models] of Object.entries(providers)) {
          for (const [model, counts] of Object.entries(models)) {
            const entry = bucket(date, provider, model)
            if (!entry) continue
            for (const field of TOKEN_FIELDS) entry[field] += counts[field]
            entry.calls += counts.calls
          }
        }
      }
      prune()
    })
  }

  function bucket(date, provider, model) {
    const day = slot(days, date, () => ({}))
    const providers = day && slot(day, provider, () => ({}))
    return providers ? slot(providers, model, emptyModel) : null
  }

  function record({ provider, model, usage, at } = {}) {
    try {
      if (disposed) return false
      if (!provider || typeof provider !== 'string' || !usage || typeof usage !== 'object') return false
      const time = at === undefined || at === null ? now() : toEpoch(at)
      if (!Number.isFinite(time)) return false
      const entry = bucket(dayKey(new Date(time)), provider, model || 'unknown')
      if (!entry) return false
      for (const field of TOKEN_FIELDS) entry[field] += toCount(usage[field])
      entry.calls += 1
      version += 1
      if (timer === null) timer = setTimeout(() => { timer = null; flush() }, Math.max(0, flushDelayMs))
      return true
    } catch (error) {
      warn(error)
      return false
    }
  }

  /** 写 *.tmp 再 rename（原子）；目录不存在自动建。日期键排序后再写，文件稳定好 diff。 */
  async function writeStore() {
    prune()
    await mkdir(path.dirname(storePath), { recursive: true })
    const payload = { v: 1, days: {} }
    for (const key of Object.keys(days).sort()) payload.days[key] = days[key]
    const temp = `${storePath}.${process.pid}.${seq++}.tmp`
    try {
      await writeFile(temp, JSON.stringify(payload), 'utf8')
      await rename(temp, storePath)
    } catch (error) {
      await unlink(temp).catch(() => {})
      throw error
    }
  }

  function flush() {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    const run = queue.then(async () => {
      if (version === saved) return false
      const target = version
      await writeStore()
      saved = target
      return true
    })
    // 一次写失败只警告一次，且不能卡死队列
    queue = run.then((written) => written, (error) => { warn(error); return false })
    return queue
  }

  function dispose() {
    disposed = true
    return flush()
  }

  return { record, flush, dispose }
}
