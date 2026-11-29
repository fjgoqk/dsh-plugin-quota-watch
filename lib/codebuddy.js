/**
 * quota-watch — CodeBuddy 数据源（本地账本扫描，不联网）。
 *
 * 扫描 ~/.codebuddy/projects 下每个子目录的 .jsonl 账本：每行一个 JSON，凡
 * providerData.rawUsage.credit 为数字且 timestamp（毫秒）落在当前自然月的
 * 记录累加为 usedCredits，并统计 calls（条数）与 sessions（去重文件名）。
 * 优先用**服务端口径**：CLI 额度耗尽时会报 429，错误信息里带权威数字
 *   「个人额度已耗尽（已用 2001.87/2000，周期 2026-11-01 至 2026-11-30）」
 * 扫描所有会话，取时间最新的一条报告作为 used/total/周期；服务端数字存在时
 * 一律以它为准（本地 rawUsage 累计会明显偏低，实测差 ~700 credits）。
 * 自校准：一旦拿到服务端报告，就用「服务端 used ÷ 同月本地 used」算出缩放系数，
 * 存到 ~/.dsh/codebuddy-scale.json（scalePath）。此后没有新报告的月份，
 * 本地估算 = 当月本地累计 × scale —— 实测本地口径约低 2.7 倍，缩放后才接近真值。
 * 完全没有服务端报告也没有 scale 时，才退回旧的校准文件偏移法：
 *   predictedUsed = page_total + (usedCredits - local_total)
 * 所有路径可注入，便于测试。
 */
import { readFile, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const DEFAULT_PROJECTS_DIR = path.join(os.homedir(), '.codebuddy', 'projects')
const DEFAULT_CALIBRATION_PATH = path.join(os.homedir(), '.dsh', 'codebuddy-calibration.json')
const DEFAULT_SCALE_PATH = path.join(os.homedir(), '.dsh', 'codebuddy-scale.json')
const DEFAULT_MONTHLY_CREDITS = 2000
// 服务端 429 文案：已用 2001.87/2000，周期 2026-11-01 至 2026-11-30
const QUOTA_RE = /已用\s*([\d.]+)\s*\/\s*([\d.]+)/
const PERIOD_RE = /周期\s*(\d{4}-\d{2}-\d{2})\s*至\s*(\d{4}-\d{2}-\d{2})/

function toFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function round(n, digits) {
  const f = 10 ** digits
  return Math.round(n * f) / f
}

function monthRange(now) {
  const d = now instanceof Date ? now : new Date(now)
  const start = new Date(d.getFullYear(), d.getMonth(), 1)
  const end = new Date(d.getFullYear(), d.getMonth() + 1, 1)
  return { start: start.getTime(), end: end.getTime() }
}

async function readScale(scalePath) {
  if (!scalePath) return null
  try {
    const parsed = JSON.parse(await readFile(scalePath, 'utf8'))
    const scale = toFiniteNumber(parsed && parsed.scale)
    if (scale === null || scale <= 0) return null
    return { scale, at: typeof parsed.at === 'number' ? parsed.at : null, serverUsed: toFiniteNumber(parsed.serverUsed), localUsed: toFiniteNumber(parsed.localUsed) }
  } catch {
    return null
  }
}

async function writeScale(scalePath, payload) {
  if (!scalePath) return
  try {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(scalePath, JSON.stringify({ v: 1, ...payload }), 'utf8')
  } catch {
    // 落盘失败不影响读数，下次再写
  }
}

async function readCalibration(calibrationPath) {
  if (!calibrationPath) return null
  let parsed
  try {
    parsed = JSON.parse(await readFile(calibrationPath, 'utf8'))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const pageTotal = toFiniteNumber(parsed.page_total)
  const localTotal = toFiniteNumber(parsed.local_total)
  if (pageTotal === null || localTotal === null) return null
  return {
    pageTotal,
    localTotal,
    at: typeof parsed.at === 'string' ? parsed.at : null,
    monthlyCredits: toFiniteNumber(parsed.monthly_credits),
  }
}

export async function readCodebuddyUsage({
  projectsDir = DEFAULT_PROJECTS_DIR,
  calibrationPath = DEFAULT_CALIBRATION_PATH,
  scalePath = DEFAULT_SCALE_PATH,
  monthlyCredits = DEFAULT_MONTHLY_CREDITS,
  now = Date.now(),
} = {}) {
  const monthly = toFiniteNumber(monthlyCredits) ?? DEFAULT_MONTHLY_CREDITS
  try {
    const { start, end } = monthRange(now)
    let usedCredits = 0
    let calls = 0
    /** 'YYYY-MM' → 该月本地 rawUsage 累计，用于推导缩放系数 */
    const monthCredits = new Map()
    /** 最新的服务端额度报告（权威口径） */
    let quotaReport = null
    const sessionNames = new Set()
    const dirs = await readdir(projectsDir, { withFileTypes: true })
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue
      const files = await readdir(path.join(projectsDir, dir.name), { withFileTypes: true })
      for (const file of files) {
        if (!file.isFile() || !file.name.endsWith('.jsonl')) continue
        const raw = await readFile(path.join(projectsDir, dir.name, file.name), 'utf8')
        for (const line of raw.split('\n')) {
          const trimmed = line.trim()
          if (!trimmed) continue
          let entry
          try {
            entry = JSON.parse(trimmed)
          } catch {
            continue
          }
          if (!entry || typeof entry !== 'object') continue
          const pd = entry.providerData
          const errMsg = pd && pd.error && typeof pd.error.message === 'string' ? pd.error.message : ''
          if (errMsg) {
            const q = QUOTA_RE.exec(errMsg)
            if (q) {
              const at = typeof entry.timestamp === 'number' ? entry.timestamp : 0
              if (!quotaReport || at >= quotaReport.at) {
                const period = PERIOD_RE.exec(errMsg)
                quotaReport = {
                  used: round(Number(q[1]), 2),
                  total: round(Number(q[2]), 2),
                  periodStart: period ? period[1] : null,
                  periodEnd: period ? period[2] : null,
                  at,
                }
              }
            }
          }
          const rawUsage = pd && pd.rawUsage
          const credit = rawUsage ? toFiniteNumber(rawUsage.credit) : null
          if (credit === null) continue
          const ts = entry.timestamp
          if (typeof ts !== 'number' || !Number.isFinite(ts)) continue
          // 逐月累计（所有月份），服务端报告所在月的本地值用来推导缩放系数
          const d = new Date(ts)
          const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
          monthCredits.set(ym, (monthCredits.get(ym) || 0) + credit)
          if (ts < start || ts >= end) continue
          usedCredits += credit
          calls += 1
          sessionNames.add(file.name)
        }
      }
    }
    usedCredits = round(usedCredits, 4)

    // 自校准：用服务端报告月的 used ÷ 本地月累计，得到缩放系数并落盘
    const storedScale = await readScale(scalePath)
    let scale = storedScale ? storedScale.scale : null
    if (quotaReport && quotaReport.periodStart) {
      const reportYm = quotaReport.periodStart.slice(0, 7)
      const localForReport = monthCredits.get(reportYm) || 0
      if (localForReport > 0 && quotaReport.used > 0) {
        const derived = quotaReport.used / localForReport
        if (derived >= 0.2 && derived <= 20) {
          scale = round(derived, 4)
          await writeScale(scalePath, {
            scale,
            at: quotaReport.at,
            serverUsed: quotaReport.used,
            localUsed: round(localForReport, 2),
            periodEnd: quotaReport.periodEnd,
          })
        }
      }
    }

    const calibration = await readCalibration(calibrationPath)
    const calEstimate = calibration
      ? calibration.pageTotal + (usedCredits - calibration.localTotal)
      : usedCredits
    const scaledEstimate = scale ? usedCredits * scale : null
    const localEstimate = scaledEstimate !== null ? scaledEstimate : calEstimate

    // 服务端报告只在它自己的计费周期仍然有效时采用
    const today = new Date(now)
    const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
    const usable = quotaReport && (!quotaReport.periodEnd || quotaReport.periodEnd >= todayKey) ? quotaReport : null

    const total = usable ? usable.total : (calibration?.monthlyCredits ?? monthly)
    const used = usable ? usable.used : round(localEstimate, 2)
    const remaining = round(Math.max(0, total - used), 2)
    return {
      ok: true,
      usedCredits,
      calls,
      sessions: sessionNames.size,
      monthlyCredits: total,
      predictedUsed: used,
      remaining,
      exhausted: remaining <= 0,
      source: usable ? 'server' : (scale ? 'scaled' : calibration ? 'calibrated' : 'local'),
      scale: usable ? scale : (scale || null),
      scaleAt: storedScale ? storedScale.at : null,
      periodStart: usable ? usable.periodStart : null,
      periodEnd: usable ? usable.periodEnd : null,
      reportedAt: usable ? usable.at : null,
      calibration,
    }
  } catch (error) {
    return {
      ok: false,
      usedCredits: 0,
      calls: 0,
      sessions: 0,
      monthlyCredits: monthly,
      predictedUsed: null,
      remaining: null,
      exhausted: false,
      source: 'error',
      calibration: null,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
