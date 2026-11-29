/**
 * quota-watch — 缓存命中统计（只读 ~/.dsh/dsh-usage/usage-ledger.json）。
 *
 * 第三方账本由另一个插件维护，这里绝不写入。结构：
 *   { version: 1, days: { 'YYYY-MM-DD': { provider: { model: { inputTokens, ... } } } } }
 * summarizeDays 是唯一的汇总口径：本文件的第三方账本和 lib/self-usage.js 的自建账本共用。
 * 日期键是本地时区的自然日；缺字段 / 非数字一律按 0 处理。
 * 命中率口径：cacheRead / (input + cacheRead + cacheWrite)，分母为 0 时为 null。
 * 所有路径和时间可注入，便于测试。
 */
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const DEFAULT_LEDGER_PATH = path.join(os.homedir(), '.dsh', 'dsh-usage', 'usage-ledger.json')
const WINDOW_DAYS = 7

function toEpoch(now) {
  return now instanceof Date ? now.getTime() : now
}

function toCount(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function localDayKey(date) {
  const p = (x) => String(x).padStart(2, '0')
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`
}

function emptyTotals() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0, cost: 0 }
}

function addModel(totals, model) {
  if (!model || typeof model !== 'object') return
  totals.input += toCount(model.inputTokens)
  totals.output += toCount(model.outputTokens)
  totals.cacheRead += toCount(model.cacheReadTokens)
  totals.cacheWrite += toCount(model.cacheWriteTokens)
  totals.calls += toCount(model.calls)
  totals.cost += toCount(model.cost)
}

function addDay(totals, day) {
  if (!day || typeof day !== 'object') return
  for (const provider of Object.values(day)) {
    if (!provider || typeof provider !== 'object') continue
    for (const model of Object.values(provider)) addModel(totals, model)
  }
}

/** total = input + output + cacheRead + cacheWrite */
function withTotal(totals) {
  totals.total = totals.input + totals.output + totals.cacheRead + totals.cacheWrite
  return totals
}

function hitRateOf(totals) {
  const denom = totals.input + totals.cacheRead + totals.cacheWrite
  return denom > 0 ? totals.cacheRead / denom : null
}

/**
 * 把一份账本的 days 对象（{ 'YYYY-MM-DD': { provider: { model: {...} } } }）
 * 汇总成今日 / 近 7 日统计；纯函数，便于测试。
 * 第三方账本（readUsageSummary）和自建账本（lib/self-usage.js）共用这一个口径。
 */
export function summarizeDays(days, now = Date.now()) {
  const at = toEpoch(now)
  const book = days && typeof days === 'object' ? days : {}
  const today = emptyTotals()
  const week = emptyTotals()
  const list = []
  for (let back = 0; back < WINDOW_DAYS; back++) {
    const date = new Date(at)
    date.setDate(date.getDate() - back)
    const key = localDayKey(date)
    const totals = emptyTotals()
    addDay(totals, book[key])
    withTotal(totals)
    list.push({ date: key, total: totals.total, cacheRead: totals.cacheRead, hitRate: hitRateOf(totals) })
    if (back === 0) Object.assign(today, totals)
    for (const field of Object.keys(week)) week[field] += totals[field]
  }
  withTotal(week)

  return {
    ok: true,
    today,
    todayHitRate: hitRateOf(today),
    week,
    weekHitRate: hitRateOf(week),
    days: list,
    updatedAt: at,
  }
}

/** 从账本 JSON 文本里取出 days 对象；空内容 / 非法 JSON 抛带可读信息的 Error。 */
function parseDays(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') throw new Error('用量账本为空')
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('用量账本不是合法 JSON（可能正在写入）')
  }
  // typeof null === 'object'，所以要显式排除 null
  return parsed && parsed.days && typeof parsed.days === 'object' ? parsed.days : {}
}

/**
 * 把账本 JSON 字符串汇总成今日 / 近 7 日统计；纯函数，便于测试。
 * 失败（空内容、非合法 JSON）返回 { ok: false, error, updatedAt }，不抛。
 */
export function parseUsageLedger(raw, now = Date.now()) {
  const at = toEpoch(now)
  let days
  try {
    days = parseDays(raw)
  } catch (error) {
    return { ok: false, error: errorText(error), updatedAt: at }
  }
  return summarizeDays(days, at)
}

/**
 * 读账本文件并取出原始 days 对象（调用方要按日期合并账本时用）。
 * 任何失败都以 { ok: false, error, days: {}, updatedAt } 返回，不抛。
 */
export async function readUsageDays({ ledgerPath = DEFAULT_LEDGER_PATH, now = Date.now() } = {}) {
  const at = toEpoch(now)
  let raw
  try {
    raw = await readFile(ledgerPath, 'utf8')
  } catch (error) {
    const message = error && error.code === 'ENOENT'
      ? '未找到用量账本'
      : `读取用量账本失败（${errorText(error)}）`
    return { ok: false, error: message, days: {}, updatedAt: at }
  }
  try {
    return { ok: true, days: parseDays(raw), updatedAt: at }
  } catch (error) {
    return { ok: false, error: errorText(error), days: {}, updatedAt: at }
  }
}

/** 读账本文件并汇总；任何失败都以 { ok: false, error, updatedAt } 返回，不抛。 */
export async function readUsageSummary({ ledgerPath = DEFAULT_LEDGER_PATH, now = Date.now() } = {}) {
  const { ok, error, days, updatedAt } = await readUsageDays({ ledgerPath, now })
  if (!ok) return { ok: false, error, updatedAt }
  return summarizeDays(days, updatedAt)
}
