import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { readCodebuddyUsage } from '../lib/codebuddy.js'

async function makeProjects() {
  const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-test-'))
  const projectsDir = path.join(root, 'projects')
  await mkdir(projectsDir, { recursive: true })
  return { root, projectsDir }
}

/** 当月 15 日 12:00（毫秒）与上月 15 日 12:00（毫秒） */
function monthTimestamps(now) {
  const d = new Date(now)
  const thisMonth = new Date(d.getFullYear(), d.getMonth(), 15, 12)
  const lastMonth = new Date(d.getFullYear(), d.getMonth() - 1, 15, 12)
  return { thisMonth: thisMonth.getTime(), lastMonth: lastMonth.getTime() }
}

function line(credit, timestamp) {
  return JSON.stringify({ timestamp, providerData: { rawUsage: { credit } } })
}

test('跨月记录被排除，credit 缺失或非数字被忽略，calls/sessions 正确统计', async () => {
  const { root, projectsDir } = await makeProjects()
  try {
    const { thisMonth, lastMonth } = monthTimestamps(Date.now())
    const sessionA = path.join(projectsDir, 'proj-a')
    const sessionB = path.join(projectsDir, 'proj-b')
    await mkdir(sessionA)
    await mkdir(sessionB)
    await writeFile(path.join(sessionA, 'aaa.jsonl'), [
      line(1.5, thisMonth),
      line(100, lastMonth), // 跨月，排除
      JSON.stringify({ timestamp: thisMonth }), // 无 credit，忽略
      line('2', thisMonth), // 非数字，忽略
      line(0.5, thisMonth),
      'not json', // 坏行，忽略
      '',
    ].join('\n'))
    await writeFile(path.join(sessionB, 'bbb.jsonl'), line(2, thisMonth))
    await writeFile(path.join(sessionB, 'ignore.txt'), line(999, thisMonth)) // 非 jsonl，忽略

    const result = await readCodebuddyUsage({ projectsDir, calibrationPath: null, scalePath: null, monthlyCredits: 100 })
    assert.equal(result.ok, true)
    assert.equal(result.usedCredits, 4)
    assert.equal(result.calls, 3)
    assert.equal(result.sessions, 2)
    assert.equal(result.monthlyCredits, 100)
    assert.equal(result.calibration, null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('无校准点：predictedUsed = usedCredits，remaining = monthlyCredits - usedCredits', async () => {
  const { root, projectsDir } = await makeProjects()
  try {
    const { thisMonth } = monthTimestamps(Date.now())
    const dir = path.join(projectsDir, 'proj')
    await mkdir(dir)
    await writeFile(path.join(dir, 's.jsonl'), line(44.2, thisMonth))
    // 校准文件不存在
    const result = await readCodebuddyUsage({
      projectsDir,
      calibrationPath: path.join(root, 'missing.json'),
      scalePath: null,
      monthlyCredits: 2000,
    })
    assert.equal(result.ok, true)
    assert.equal(result.predictedUsed, 44.2)
    assert.equal(result.remaining, 1955.8)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('有校准点：predictedUsed = page_total + (usedCredits - local_total)', async () => {
  const { root, projectsDir } = await makeProjects()
  try {
    const { thisMonth } = monthTimestamps(Date.now())
    const dir = path.join(projectsDir, 'proj')
    await mkdir(dir)
    await writeFile(path.join(dir, 's.jsonl'), line(44.2, thisMonth))
    const calibrationPath = path.join(root, 'cal.json')
    await writeFile(calibrationPath, JSON.stringify({
      page_total: 816.29,
      local_total: 44.2,
      at: '2026-11-24T04:06:00+08:00',
      monthly_credits: 2000,
    }))
    const result = await readCodebuddyUsage({ projectsDir, calibrationPath, scalePath: null, monthlyCredits: 2000 })
    assert.equal(result.ok, true)
    assert.equal(result.predictedUsed, 816.29)
    assert.equal(result.remaining, 1183.71)
    assert.deepEqual(result.calibration, {
      pageTotal: 816.29,
      localTotal: 44.2,
      at: '2026-11-24T04:06:00+08:00',
      monthlyCredits: 2000,
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('monthlyCredits 默认 2000；目录不存在时 ok=false 且带 error', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'codebuddy-test-'))
  try {
    const defaultResult = await readCodebuddyUsage({
      projectsDir: root, // 空目录
      calibrationPath: null,
      scalePath: null,
    })
    assert.equal(defaultResult.ok, true)
    assert.equal(defaultResult.monthlyCredits, 2000)
    assert.equal(defaultResult.usedCredits, 0)

    const bad = await readCodebuddyUsage({
      projectsDir: path.join(root, 'nope'),
      calibrationPath: null,
      scalePath: null,
    })
    assert.equal(bad.ok, false)
    assert.equal(typeof bad.error, 'string')
    assert.ok(bad.error.length > 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('月边界：当月第一毫秒计入，次月第一毫秒排除', async () => {
  const { root, projectsDir } = await makeProjects()
  try {
    const now = Date.now()
    const d = new Date(now)
    const start = new Date(d.getFullYear(), d.getMonth(), 1).getTime()
    const end = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime()
    const dir = path.join(projectsDir, 'proj')
    await mkdir(dir)
    await writeFile(path.join(dir, 's.jsonl'), [
      line(1, start),
      line(1, end - 1),
      line(1, end), // 次月，排除
    ].join('\n'))
    const result = await readCodebuddyUsage({ projectsDir, calibrationPath: null, scalePath: null, monthlyCredits: 100, now })
    assert.equal(result.usedCredits, 2)
    assert.equal(result.calls, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
