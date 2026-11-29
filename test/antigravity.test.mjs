import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseUsage } from '../lib/antigravity.js'

const TSV = [
  'Gemini Models\tWeekly Limit Remaining\t99%\t2026-12-05T03:33:51Z',
  'Gemini Models\tFive Hour Limit Remaining\t98%\t2026-11-28T08:33:51Z',
  'Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z',
  'Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z',
].join('\n')

test('解析两个模型池的剩余百分比、重置时间与未启用状态', () => {
  const now = Date.parse('2026-11-28T03:40:00Z')
  const pools = parseUsage(TSV, now)
  assert.ok(pools)
  assert.equal(pools.gemini.fiveHourRemaining, 98)
  assert.equal(pools.gemini.weeklyRemaining, 99)
  assert.equal(pools.gemini.fiveHourActive, true)
  // 2026-11-28T08:33:51Z 距 now 约 4h53m
  assert.equal(pools.gemini.fiveHourResetAt, Math.floor(Date.parse('2026-11-28T08:33:51Z') / 1000))
  assert.ok(pools.gemini.fiveHourResetInSeconds > 17000 && pools.gemini.fiveHourResetInSeconds < 18000)
  assert.equal(pools.other.fiveHourRemaining, 100)
  assert.equal(pools.other.fiveHourActive, false)
  assert.equal(pools.other.fiveHourResetAt, null)
})

test('无有效行时返回 null；单池缺失不影响另一池', () => {
  assert.equal(parseUsage(''), null)
  assert.equal(parseUsage('some warning line\n'), null)
  const onlyGemini = 'Gemini Models\tFive Hour Limit Remaining\t42%\t2026-11-28T08:33:51Z'
  const pools = parseUsage(onlyGemini, Date.parse('2026-11-28T03:40:00Z'))
  assert.equal(pools.gemini.fiveHourRemaining, 42)
  assert.equal(pools.gemini.weeklyRemaining, null)
  assert.equal(pools.other.fiveHourRemaining, null)
})

test('百分比带空格或非数字时安全处理', () => {
  const pools = parseUsage('Gemini Models\tWeekly Limit Remaining\t 7 % \t2026-12-05T03:33:51Z', Date.now())
  assert.equal(pools.gemini.weeklyRemaining, 7)
  assert.equal(parseUsage('Gemini Models\tWeekly Limit Remaining\t—\t2026-12-05T03:33:51Z', Date.now()), null)
})
