import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { readCodebuddyUsage } from '../lib/codebuddy.js'

/** 造一个只有一条 429 额度报告的会话目录 */
async function withProjects(lines, run) {
  const root = await mkdtemp(path.join(tmpdir(), 'cb-server-test-'))
  const projectsDir = path.join(root, 'projects')
  await mkdir(path.join(projectsDir, 'proj-1'), { recursive: true })
  await writeFile(path.join(projectsDir, 'proj-1', 's1.jsonl'), lines.join('\n'))
  try {
    return await run(projectsDir)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const quotaLine = (used, total, periodEnd, timestamp) => JSON.stringify({
  timestamp,
  providerData: {
    skipRun: true,
    error: {
      code: 14012,
      message: `429 个人额度已耗尽（已用 ${used}/${total}，周期 2026-11-01 至 ${periodEnd}），将于周期结束后自动重置。`,
      status: 429,
    },
  },
})

test('服务端 429 报告优先于本地估算：已用/总额/周期/用尽状态都对', async () => {
  const now = Date.now()
  await withProjects([
    JSON.stringify({ timestamp: now, providerData: { rawUsage: { credit: 1.5 } } }),
    quotaLine('2001.87', '2000', '2026-11-30', now),
  ], async (projectsDir) => {
    const r = await readCodebuddyUsage({ projectsDir, calibrationPath: null, scalePath: null, now })
    assert.equal(r.ok, true)
    assert.equal(r.source, 'server')
    assert.equal(r.predictedUsed, 2001.87)
    assert.equal(r.monthlyCredits, 2000)
    assert.equal(r.remaining, 0)
    assert.equal(r.exhausted, true)
    assert.equal(r.periodStart, '2026-11-01')
    assert.equal(r.periodEnd, '2026-11-30')
    // 本地累计仍然保留，方便审计
    assert.equal(r.usedCredits, 1.5)
  })
})

test('多条报告取时间最新的那条', async () => {
  const now = Date.now()
  await withProjects([
    quotaLine('100', '2000', '2026-11-30', now - 60_000),
    quotaLine('1500', '2000', '2026-11-30', now),
  ], async (projectsDir) => {
    const r = await readCodebuddyUsage({ projectsDir, calibrationPath: null, scalePath: null, now })
    assert.equal(r.predictedUsed, 1500)
    assert.equal(r.remaining, 500)
    assert.equal(r.exhausted, false)
  })
})

test('报告周期已经过期时退回本地口径', async () => {
  const now = Date.now()
  await withProjects([
    quotaLine('2001.87', '2000', '2026-10-31', now),
    JSON.stringify({ timestamp: now, providerData: { rawUsage: { credit: 12 } } }),
  ], async (projectsDir) => {
    const r = await readCodebuddyUsage({ projectsDir, calibrationPath: null, scalePath: null, now })
    assert.equal(r.source, 'local')
    assert.equal(r.predictedUsed, 12)
    assert.equal(r.monthlyCredits, 2000)
    assert.equal(r.exhausted, false)
  })
})

test('自校准：用服务端报告月的比例推导缩放系数并落盘，之后无报告月份按比例估算', async () => {
  const nov = Date.parse('2026-11-15T12:00:00+08:00')
  const dec = Date.parse('2026-12-10T12:00:00+08:00')
  const root = await mkdtemp(path.join(tmpdir(), 'cb-scale-test-'))
  const projectsDir = path.join(root, 'projects')
  const scalePath = path.join(root, 'codebuddy-scale.json')
  await mkdir(path.join(projectsDir, 'proj-1'), { recursive: true })
  // 11 月：本地记录 100，服务端报告 260 → scale 2.6
  await writeFile(path.join(projectsDir, 'proj-1', 's1.jsonl'), [
    JSON.stringify({ timestamp: nov, providerData: { rawUsage: { credit: 100 } } }),
    quotaLine('260', '2000', '2026-11-30', nov),
  ].join('\n'))
  try {
    const novRun = await readCodebuddyUsage({ projectsDir, calibrationPath: null, scalePath, now: nov })
    assert.equal(novRun.source, 'server')
    assert.equal(novRun.scale, 2.6)
    const saved = JSON.parse(await (await import('node:fs/promises')).readFile(scalePath, 'utf8'))
    assert.equal(saved.scale, 2.6)
    assert.equal(saved.localUsed, 100)

    // 12 月：报告周期已过（11-30），本地 50 → 估算 50 × 2.6 = 130
    await writeFile(path.join(projectsDir, 'proj-1', 's2.jsonl'), [
      JSON.stringify({ timestamp: dec, providerData: { rawUsage: { credit: 50 } } }),
    ].join('\n'))
    const decRun = await readCodebuddyUsage({ projectsDir, calibrationPath: null, scalePath, now: dec })
    assert.equal(decRun.source, 'scaled')
    assert.equal(decRun.predictedUsed, 130)
    assert.equal(decRun.exhausted, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
