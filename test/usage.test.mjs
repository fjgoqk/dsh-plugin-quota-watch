import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseUsageLedger, readUsageSummary } from '../lib/usage.js'

/** 生成某一天单个模型的手写条目；未给出的字段不写进 JSON（模拟缺字段） */
function entry(fields) {
  return { 'deepseek-official': { 'deepseek-flash': fields } }
}

/** 近似相等（cost 等浮点累加值不做精确比较） */
function approx(actual, expected, eps = 1e-9) {
  assert.equal(typeof actual, 'number')
  assert.ok(Math.abs(actual - expected) < eps, `${actual} ≠ ${expected}`)
}

/** 固定“现在”：本地时间 2026-11-28 00:00:30（刚过零点 30 秒），与机器时区无关 */
const NOW = new Date(2026, 10, 28, 0, 0, 30).getTime()

async function withLedger(content, run) {
  const root = await mkdtemp(path.join(tmpdir(), 'usage-test-'))
  const ledgerPath = path.join(root, 'usage-ledger.json')
  if (content !== null) await writeFile(ledgerPath, content)
  try {
    return await run(ledgerPath)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('空内容：parseUsageLedger 不抛，返回 ok=false 与可读 error', () => {
  for (const raw of ['', '   ', '\n\t', null, undefined, 123]) {
    const result = parseUsageLedger(raw, NOW)
    assert.equal(result.ok, false)
    assert.equal(typeof result.error, 'string')
    assert.ok(result.error.length > 0)
    assert.equal(result.updatedAt, NOW)
  }
})

test('空文件 / 非法 JSON / 文件不存在：readUsageSummary 不抛，error 可读', async () => {
  const cases = [
    { content: '', error: '用量账本为空' },
    { content: '{"version": 1, "days": {', error: '合法 JSON' },
    { content: null, error: '未找到用量账本' },
  ]
  for (const { content, error } of cases) {
    await withLedger(content, async (ledgerPath) => {
      const result = await readUsageSummary({ ledgerPath, now: NOW })
      assert.equal(result.ok, false)
      assert.ok(result.error.includes(error), `error 应包含「${error}」，实际：${result.error}`)
      assert.equal(result.updatedAt, NOW)
    })
  }
})

test('空对象 / days 缺失：合法但全 0，命中率分母为 0 时为 null（不是 NaN/Infinity）', () => {
  for (const raw of ['{}', '{"days":{}}', '{"days":null}', '{"days":"oops"}', '[]', 'null']) {
    const result = parseUsageLedger(raw, NOW)
    assert.equal(result.ok, true)
    assert.deepEqual(result.today, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0, cost: 0 })
    assert.deepEqual(result.week, result.today)
    assert.equal(result.todayHitRate, null)
    assert.equal(result.weekHitRate, null)
    assert.equal(result.days.length, 7)
    assert.ok(result.days.every((day) => day.hitRate === null && day.total === 0))
  }
})

test('只有 input 没有 cacheRead（分母非 0）：命中率为 0 而不是 null', () => {
  const raw = JSON.stringify({ days: { '2026-11-28': entry({ inputTokens: 100, outputTokens: 50 }) } })
  const result = parseUsageLedger(raw, NOW)
  assert.equal(result.today.input, 100)
  assert.equal(result.today.total, 150)
  assert.equal(result.todayHitRate, 0)
  assert.equal(result.weekHitRate, 0)
  assert.equal(result.days[0].hitRate, 0)
  assert.equal(result.days[6].hitRate, null)
})

test('有 cacheRead 时按 cacheRead / (input + cacheRead + cacheWrite) 计算', () => {
  const raw = JSON.stringify({ days: { '2026-11-28': entry({ inputTokens: 30, cacheReadTokens: 60, cacheWriteTokens: 10 }) } })
  const result = parseUsageLedger(raw, NOW)
  approx(result.todayHitRate, 0.6)
  approx(result.weekHitRate, 0.6)
  approx(result.days[0].hitRate, 0.6)
  assert.equal(result.today.total, 100)
})

test('缺字段 / 非数字一律按 0：多条目跨 provider、model 累加，只累加到“今天”', () => {
  const raw = JSON.stringify({
    version: 1,
    days: {
      '2026-11-28': {
        'deepseek-official': {
          'deepseek-flash': { inputTokens: 100, outputTokens: 40, cacheReadTokens: 900, cacheWriteTokens: 0, calls: 3, cost: 0.5 },
          'deepseek-pro': { inputTokens: '120', outputTokens: null, cacheReadTokens: NaN, calls: true, cost: 'x' },
          'deepseek-bad': 'not-an-object',
          'deepseek-empty': {},
        },
        'other-provider': { 'some-model': { inputTokens: -5, cacheReadTokens: 50, calls: 1.5, cost: 0.25 } },
        'broken-provider': 42,
      },
      '2026-11-27': entry({ inputTokens: 7, outputTokens: 7, cacheReadTokens: 7, calls: 1, cost: 1 }),
    },
  })
  const result = parseUsageLedger(raw, NOW)
  assert.equal(result.ok, true)
  // 100 + 0 + (-5)；output 只有 40；cacheRead 900 + 50；calls 3 + 1.5
  assert.deepEqual(result.today, {
    input: 95, output: 40, cacheRead: 950, cacheWrite: 0, total: 1085, calls: 4.5, cost: 0.75,
  })
  approx(result.todayHitRate, 950 / 1045)
  // 近 7 日 = 今天 + 11-27
  assert.equal(result.week.input, 102)
  assert.equal(result.week.output, 47)
  assert.equal(result.week.cacheRead, 957)
  assert.equal(result.week.total, 1106)
  assert.equal(result.week.calls, 5.5)
  approx(result.week.cost, 1.75)
  approx(result.weekHitRate, 957 / 1059)
  assert.equal(result.days[0].total, 1085)
  assert.equal(result.days[0].cacheRead, 950)
})

test('跨日边界：以本地时区自然日为准，零点前 1 秒算昨天', () => {
  // now = 2026-11-28 00:00:30 本地；11-27 是“昨天”，进 week 不进 today
  const raw = JSON.stringify({
    days: {
      '2026-11-27': entry({ inputTokens: 1, cacheReadTokens: 9 }),
      '2026-11-28': entry({ inputTokens: 1, cacheReadTokens: 1 }),
    },
  })
  const result = parseUsageLedger(raw, NOW)
  assert.equal(result.days[0].date, '2026-11-28')
  assert.equal(result.days[1].date, '2026-11-27')
  assert.equal(result.today.cacheRead, 1)
  approx(result.todayHitRate, 0.5)
  assert.equal(result.week.cacheRead, 10)
  approx(result.weekHitRate, 10 / 12)

  // 同一份账本，now = 2026-11-27 23:59:59 本地：11-28 的数据落在窗口之外
  const before = parseUsageLedger(raw, new Date(2026, 10, 27, 23, 59, 59).getTime())
  assert.equal(before.days[0].date, '2026-11-27')
  assert.equal(before.today.cacheRead, 9)
  assert.equal(before.week.cacheRead, 9)
})

test('7 天窗口：含今天在内最近 7 个自然日，新的在前；第 8 天与未来日期不计入', () => {
  const days = {}
  // 11-21 是第 8 天（排除）；11-22 … 11-28 共 7 天计入；11-29 是未来（排除）
  for (let day = 21; day <= 29; day++) {
    days[`2026-11-${day}`] = entry({ inputTokens: day, cacheReadTokens: day * 10, calls: 1 })
  }
  const result = parseUsageLedger(JSON.stringify({ version: 1, days }), NOW)
  assert.deepEqual(result.days.map((day) => day.date), [
    '2026-11-28', '2026-11-27', '2026-11-26', '2026-11-25', '2026-11-24', '2026-11-23', '2026-11-22',
  ])
  const sum = (a, b) => {
    let total = 0
    for (let day = a; day <= b; day++) total += day
    return total
  }
  assert.equal(result.today.input, 28)
  assert.equal(result.today.cacheRead, 280)
  assert.equal(result.today.total, 28 * 11)
  assert.equal(result.week.input, sum(22, 28))
  assert.equal(result.week.cacheRead, sum(22, 28) * 10)
  assert.equal(result.week.calls, 7)
  assert.equal(result.days[6].date, '2026-11-22')
  assert.equal(result.days[6].total, 22 * 11)
  assert.equal(result.days[6].cacheRead, 220)
  approx(result.days[6].hitRate, 10 / 11)
})

test('readUsageSummary：读到文件时返回与 parseUsageLedger 相同的结构', async () => {
  const raw = JSON.stringify({
    version: 1,
    days: { '2026-11-28': entry({ inputTokens: 81567, outputTokens: 89093, cacheReadTokens: 8563712, cacheWriteTokens: 0, calls: 87, cost: 0.609 }) },
  })
  await withLedger(raw, async (ledgerPath) => {
    const result = await readUsageSummary({ ledgerPath, now: new Date(NOW) })
    assert.deepEqual(result, parseUsageLedger(raw, NOW))
    assert.equal(result.ok, true)
    assert.equal(result.updatedAt, NOW)
    assert.equal(result.today.calls, 87)
    assert.equal(result.today.total, 81567 + 89093 + 8563712)
    approx(result.todayHitRate, 8563712 / (81567 + 8563712))
  })
})
