/**
 * quota-watch — Antigravity CLI（agy）数据源。
 *
 * 口径：Antigravity 的额度只有服务端知道，唯一权威读法是 `agy -p /usage`，
 * 输出 4 行 TSV：
 *   Gemini Models\tWeekly Limit Remaining\t99%\t2026-12-05T03:33:51Z
 *   Gemini Models\tFive Hour Limit Remaining\t98%\t2026-11-28T08:33:51Z
 *   Claude and GPT models\t...
 * 注意 % 是「剩余」，与 Codex 的 used_percent 方向相反；重置时间为 UTC ISO。
 * 未启用过的池子（如 Claude/GPT 池）重置时间为 1970 纪元 → active=false。
 *
 * 每读一次要起一次 228MB 的 Go 二进制（约 2–4 秒），调用方务必配 TTL 缓存。
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DEFAULT_TIMEOUT_MS = 25000

export function resolveAgyBin(explicit) {
  const candidates = []
  if (explicit && typeof explicit === 'string' && explicit.trim()) candidates.push(explicit.trim())
  if (process.env.AGY_BIN) candidates.push(process.env.AGY_BIN)
  candidates.push(path.join(os.homedir(), '.local', 'bin', 'agy'))
  candidates.push('/usr/local/bin/agy')
  candidates.push('/opt/homebrew/bin/agy')
  for (const c of candidates) {
    try {
      if (existsSync(c)) return c
    } catch {
      /* ignore */
    }
  }
  return 'agy'
}

function parsePct(text) {
  const m = /(\d+)\s*%/.exec(String(text || ''))
  return m ? Number(m[1]) : null
}

function parseResetIso(text) {
  const s = String(text || '').trim()
  if (!s || s.startsWith('1970')) return null
  const ms = Date.parse(s)
  if (!Number.isFinite(ms)) return null
  return Math.floor(ms / 1000)
}

/** 把 `agy -p /usage` 的 TSV 解析成 { gemini, other }；纯函数，便于测试。 */
export function parseUsage(raw, now = Date.now()) {
  const pools = {
    gemini: { fiveHourRemaining: null, weeklyRemaining: null, fiveHourResetAt: null, weeklyResetAt: null },
    other: { fiveHourRemaining: null, weeklyRemaining: null, fiveHourResetAt: null, weeklyResetAt: null },
  }
  let seen = 0
  for (const line of String(raw || '').split('\n')) {
    const cols = line.split('\t').map((c) => c.trim())
    if (cols.length < 3) continue
    const [family, metric, pctCell] = cols
    const resetCell = cols[3] || ''
    const pool = /gemini/i.test(family) ? pools.gemini : /claude|gpt/i.test(family) ? pools.other : null
    if (!pool) continue
    const pct = parsePct(pctCell)
    const kind = /five/i.test(metric) ? 'five' : /weekly/i.test(metric) ? 'weekly' : null
    if (!kind || pct === null) continue
    seen += 1
    if (kind === 'five') {
      pool.fiveHourRemaining = pct
      pool.fiveHourResetAt = parseResetIso(resetCell)
    } else {
      pool.weeklyRemaining = pct
      pool.weeklyResetAt = parseResetIso(resetCell)
    }
  }
  for (const pool of Object.values(pools)) {
    pool.fiveHourActive = pool.fiveHourResetAt !== null
    pool.weeklyActive = pool.weeklyResetAt !== null
    if (pool.fiveHourResetAt !== null) pool.fiveHourResetInSeconds = Math.max(0, pool.fiveHourResetAt - Math.floor(now / 1000))
    if (pool.weeklyResetAt !== null) pool.weeklyResetInSeconds = Math.max(0, pool.weeklyResetAt - Math.floor(now / 1000))
  }
  if (seen === 0) return null
  return pools
}

export async function readAntigravityUsage({ binPath, timeoutMs = DEFAULT_TIMEOUT_MS, now = Date.now() } = {}) {
  const bin = resolveAgyBin(binPath)
  try {
    const raw = await new Promise((resolve, reject) => {
      execFile(
        bin,
        ['-p', '/usage'],
        {
          timeout: timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
          cwd: os.tmpdir(),
          env: { ...process.env, TERM: 'dumb', NO_COLOR: '1' },
        },
        (error, stdout) => {
          if (error) {
            reject(error)
            return
          }
          resolve(stdout)
        },
      )
    })
    const pools = parseUsage(raw, now)
    if (!pools) {
      const text = String(raw || '').trim().slice(0, 200)
      throw new Error(text ? `agy -p /usage 未返回可识别的额度行：${text}` : 'agy -p /usage 无输出')
    }
    return { ok: true, bin, ...pools, updatedAt: Date.now() }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, bin, error: message, updatedAt: Date.now() }
  }
}
