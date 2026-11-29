import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createUsageRecorder, readSelfUsage } from '../lib/self-usage.js'
import { readUsageDays, readUsageSummary, summarizeDays } from '../lib/usage.js'

/** 固定“现在”：本地时间 2026-11-28 12:00:00，与机器时区无关 */
const NOW = new Date(2026, 10, 28, 12, 0, 0).getTime()
/** n 天前的同一时刻 */
const daysAgo = (n) => new Date(2026, 10, 28 - n, 12, 0, 0).getTime()

const zeros = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0, cost: 0 }

/** 近似相等（命中率是浮点除法，不做精确比较） */
function approx(actual, expected, eps = 1e-12) {
  assert.equal(typeof actual, 'number', `期望数字，实际 ${actual}`)
  assert.ok(Math.abs(actual - expected) < eps, `${actual} ≠ ${expected}`)
}

/** 所有文件都建在临时目录里；绝不碰真实的 ~/.dsh/quota-watch/usage.json */
async function withRoot(run) {
  const root = await mkdtemp(path.join(tmpdir(), 'self-usage-test-'))
  try {
    return await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('连续 record() 后 flush()：readSelfUsage 数字正确，store 目录自动创建、去抖落盘、原子不留 tmp', async () => {
  await withRoot(async (root) => {
    // 目录原本不存在，落盘时要自动建
    const dir = path.join(root, 'nested', 'quota-watch')
    const storePath = path.join(dir, 'usage.json')
    const recorder = createUsageRecorder({ storePath, flushDelayMs: 40, now: () => NOW })

    assert.equal(recorder.record({
      provider: 'deepseek-official', model: 'deepseek-v4.1-flash',
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 900, cacheWriteTokens: 0 },
    }), true)
    // 只进内存，去抖窗口内还没落盘
    await assert.rejects(readFile(storePath))

    assert.equal(recorder.record({
      provider: 'deepseek-official', model: 'deepseek-v4.1-flash',
      usage: { inputTokens: 30, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 10 },
    }), true)
    assert.equal(recorder.record({
      provider: 'deepseek-official', model: 'deepseek-pro',
      usage: { inputTokens: 7, cacheReadTokens: 3 },
    }), true)
    assert.equal(recorder.record({
      provider: 'openai', model: 'gpt', at: NOW,
      usage: { inputTokens: 1000, cacheReadTokens: 1000 },
    }), true)
    // 昨天的记录：进 week，不进 today
    assert.equal(recorder.record({
      provider: 'deepseek-official', model: 'deepseek-v4.1-flash', at: daysAgo(1),
      usage: { inputTokens: 1, cacheReadTokens: 9 },
    }), true)
    // provider 为空 / usage 缺失 / 非法入参：直接忽略，不抛
    assert.equal(recorder.record({ provider: '', model: 'm', usage: { inputTokens: 999 } }), false)
    assert.equal(recorder.record({ provider: 'x' }), false)
    assert.equal(recorder.record(undefined), false)
    assert.equal(recorder.record({ provider: 'x', usage: { inputTokens: 1 }, at: 'garbage' }), false)

    // 等过去抖窗口：不用手动 flush 也会自动落盘
    await sleep(120)
    const onDisk = JSON.parse(await readFile(storePath, 'utf8'))
    assert.deepEqual(onDisk, {
      v: 1,
      days: {
        '2026-11-27': {
          'deepseek-official': {
            'deepseek-v4.1-flash': { inputTokens: 1, outputTokens: 0, cacheReadTokens: 9, cacheWriteTokens: 0, calls: 1 },
          },
        },
        '2026-11-28': {
          'deepseek-official': {
            'deepseek-v4.1-flash': { inputTokens: 130, outputTokens: 70, cacheReadTokens: 960, cacheWriteTokens: 10, calls: 2 },
            'deepseek-pro': { inputTokens: 7, outputTokens: 0, cacheReadTokens: 3, cacheWriteTokens: 0, calls: 1 },
          },
          openai: {
            gpt: { inputTokens: 1000, outputTokens: 0, cacheReadTokens: 1000, cacheWriteTokens: 0, calls: 1 },
          },
        },
      },
    })
    // 原子写：只剩正式文件，没有 *.tmp 残留
    assert.deepEqual(await readdir(dir), ['usage.json'])

    const result = await readSelfUsage({ storePath, now: NOW })
    assert.equal(result.ok, true)
    // 今天：input 100+30+7+1000=1137，cacheRead 900+60+3+1000=1963，cacheWrite 10 → 分母 3110
    assert.deepEqual(result.today, { input: 1137, output: 70, cacheRead: 1963, cacheWrite: 10, total: 3180, calls: 4, cost: 0 })
    approx(result.todayHitRate, 1963 / 3110)
    // 近 7 日再叠上昨天（input 1 / cacheRead 9）→ 分母 3120
    assert.deepEqual(result.week, { input: 1138, output: 70, cacheRead: 1972, cacheWrite: 10, total: 3190, calls: 5, cost: 0 })
    approx(result.weekHitRate, 1972 / 3120)
    assert.deepEqual(result.days.map((day) => day.date), [
      '2026-11-28', '2026-11-27', '2026-11-26', '2026-11-25', '2026-11-24', '2026-11-23', '2026-11-22',
    ])
    assert.deepEqual(result.days[0], { date: '2026-11-28', total: 3180, cacheRead: 1963, hitRate: 1963 / 3110 })
    assert.deepEqual(result.days[1], { date: '2026-11-27', total: 10, cacheRead: 9, hitRate: 0.9 })
    assert.equal(result.since, '2026-11-27')

    // 并发 flush 串行执行：没有新记录时不重写、不报错，文件仍然合法
    assert.deepEqual(await Promise.all([recorder.flush(), recorder.flush(), recorder.flush()]), [false, false, false])
    assert.deepEqual(JSON.parse(await readFile(storePath, 'utf8')), onDisk)

    // dispose 后不再记账
    await recorder.dispose()
    assert.equal(recorder.record({ provider: 'p', usage: { inputTokens: 1 } }), false)
    assert.deepEqual(JSON.parse(await readFile(storePath, 'utf8')), onDisk)
  })
})

test('重启续记：新 recorder 先读出旧账本再叠加增量（创建后立刻 flush 也不丢旧数据）', async () => {
  await withRoot(async (root) => {
    const storePath = path.join(root, 'usage.json')
    const first = createUsageRecorder({ storePath, now: () => NOW })
    first.record({ provider: 'p', model: 'm', usage: { inputTokens: 10, cacheReadTokens: 10 } })
    await first.flush()
    await first.dispose()

    const second = createUsageRecorder({ storePath, now: () => NOW })
    second.record({ provider: 'p', model: 'm', usage: { inputTokens: 1, cacheReadTokens: 1 } })
    assert.equal(await second.flush(), true)
    await second.dispose()

    const result = await readSelfUsage({ storePath, now: NOW })
    assert.equal(result.today.calls, 2)
    assert.equal(result.today.input, 11)
    assert.equal(result.today.cacheRead, 11)
    assert.equal(result.since, '2026-11-28')
  })
})

test('保留期截断：retentionDays=3 + 跨 5 天的记录，只留最近 3 个自然日；默认 30 天同理', async () => {
  await withRoot(async (root) => {
    const storePath = path.join(root, 'usage.json')
    const recorder = createUsageRecorder({ storePath, flushDelayMs: 60000, retentionDays: 3, now: () => NOW })
    for (let back = 0; back <= 4; back++) {
      recorder.record({ provider: 'p', model: 'm', at: daysAgo(back), usage: { inputTokens: 10 } })
    }
    assert.equal(await recorder.flush(), true)
    await recorder.dispose()

    const onDisk = JSON.parse(await readFile(storePath, 'utf8'))
    assert.deepEqual(Object.keys(onDisk.days), ['2026-11-26', '2026-11-27', '2026-11-28'])

    const result = await readSelfUsage({ storePath, now: NOW })
    assert.equal(result.since, '2026-11-26')
    assert.equal(result.today.calls, 1)
    assert.equal(result.week.calls, 3)
    assert.deepEqual(result.days.map((day) => day.total), [10, 10, 10, 0, 0, 0, 0])

    // 默认保留 30 天：文件里 27 天前的保留，58 天前的被丢掉
    const wide = { v: 1, days: {
      '2026-11-01': { p: { m: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, calls: 1 } } },
      '2026-10-01': { p: { m: { inputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, calls: 1 } } },
    } }
    await writeFile(storePath, JSON.stringify(wide))
    const keeper = createUsageRecorder({ storePath, now: () => NOW })
    keeper.record({ provider: 'p', model: 'm', usage: { inputTokens: 3 } })
    await keeper.flush()
    await keeper.dispose()
    assert.deepEqual(Object.keys(JSON.parse(await readFile(storePath, 'utf8')).days), ['2026-11-01', '2026-11-28'])
  })
})

test('store 文件不存在 / 损坏 / 结构不对：readSelfUsage 当作空账本，不抛；recorder 照常续写', async () => {
  const broken = [
    null, // 文件不存在
    'not json {{{',
    '',
    '[]',
    'null',
    '{"v":1,"days":[]}',
    '{"v":1,"days":{"2026-11-28":"oops"}}',
    '{"v":1,"days":{"2026-11-28":{"p":"oops","q":{"m":42,"n":{"inputTokens":"x","calls":null}}}}}',
    '{"v":1,"days":{"garbage":{"p":{"m":{"inputTokens":50,"calls":1}}}}}',
    '{"v":1,"days":{"2026-11-28":{"__proto__":{"m":{"inputTokens":50,"calls":1}}}}}',
  ]
  await withRoot(async (root) => {
    const storePath = path.join(root, 'usage.json')
    for (const content of broken) {
      if (content !== null) await writeFile(storePath, content)
      const result = await readSelfUsage({ storePath, now: NOW })
      assert.equal(result.ok, true)
      assert.deepEqual(result.today, zeros)
      assert.deepEqual(result.week, zeros)
      assert.equal(result.todayHitRate, null)
      assert.equal(result.weekHitRate, null)
      assert.equal(result.days.length, 7)
      assert.equal(result.since, null)
      assert.equal(({}).inputTokens, undefined, '__proto__ 不能被写进 Object.prototype')
    }

    // 损坏文件上创建 recorder：当空账本，新记录照常落盘成合法 store
    await writeFile(storePath, 'not json {{{')
    const recorder = createUsageRecorder({ storePath, flushDelayMs: 60000, now: () => NOW })
    recorder.record({ provider: 'p', model: 'm', usage: { inputTokens: 4, cacheReadTokens: 8 } })
    assert.equal(await recorder.flush(), true)
    await recorder.dispose()
    const result = await readSelfUsage({ storePath, now: NOW })
    assert.equal(result.today.calls, 1)
    assert.equal(result.today.input, 4)
    assert.equal(result.since, '2026-11-28')
  })
})

test('summarizeDays 与 readUsageSummary / readSelfUsage 口径一致：同一份 days 三种入口结果相等', async () => {
  await withRoot(async (root) => {
    // 自建 store 格式没有 cost 字段，所以三方相等的这份 days 不带 cost（差异见本测试末尾）
    const days = {
      '2026-11-22': { p: { m: { inputTokens: 11, outputTokens: 5, cacheReadTokens: 44, cacheWriteTokens: 1, calls: 2 } } },
      '2026-11-26': { p: { m: { inputTokens: 3, cacheReadTokens: 1 } } },
      '2026-11-28': { 'deepseek-official': { a: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 70, calls: 1 } } },
      '2026-11-29': { p: { m: { inputTokens: 999 } } }, // 未来日期不计入
    }
    const expected = { ok: true, ...summarizeDays(days, NOW) }

    // 先钉住口径本身，避免“自己和自己相等”的空测试
    assert.deepEqual(Object.keys(expected), ['ok', 'today', 'todayHitRate', 'week', 'weekHitRate', 'days', 'updatedAt'])
    assert.deepEqual(expected.today, { input: 10, output: 20, cacheRead: 70, cacheWrite: 0, total: 100, calls: 1, cost: 0 })
    approx(expected.todayHitRate, 70 / 80)
    assert.deepEqual(expected.week, { input: 24, output: 25, cacheRead: 115, cacheWrite: 1, total: 165, calls: 3, cost: 0 })
    approx(expected.weekHitRate, 115 / 140)
    assert.equal(expected.updatedAt, NOW)

    const ledgerPath = path.join(root, 'usage-ledger.json')
    await writeFile(ledgerPath, JSON.stringify({ version: 1, days }))
    assert.deepEqual(await readUsageSummary({ ledgerPath, now: NOW }), expected)
    assert.deepEqual(await readUsageSummary({ ledgerPath, now: new Date(NOW) }), expected)
    assert.deepEqual(await readUsageDays({ ledgerPath, now: NOW }), { ok: true, days, updatedAt: NOW })

    const storePath = path.join(root, 'usage.json')
    await writeFile(storePath, JSON.stringify({ v: 1, days }))
    assert.deepEqual(await readSelfUsage({ storePath, now: NOW }), { ...expected, since: '2026-11-22' })

    // 已知差异：第三方账本条目可以带 cost，readUsageSummary 会累加；自建 store 不记 cost，恒为 0
    const withCost = { '2026-11-22': { p: { m: { inputTokens: 1, cacheReadTokens: 1, calls: 1, cost: 0.3 } } } }
    await writeFile(ledgerPath, JSON.stringify({ version: 1, days: withCost }))
    await writeFile(storePath, JSON.stringify({ v: 1, days: withCost }))
    assert.equal((await readUsageSummary({ ledgerPath, now: NOW })).week.cost, 0.3)
    assert.equal((await readSelfUsage({ storePath, now: NOW })).week.cost, 0)
  })
})

test('命中率分母为 0 时为 null（只有 output，或全空）；有 input 无 cacheRead 时是 0', async () => {
  assert.equal(summarizeDays({}, NOW).todayHitRate, null)
  assert.equal(summarizeDays({}, NOW).weekHitRate, null)
  assert.equal(summarizeDays({ '2026-11-28': { p: { m: { outputTokens: 5 } } } }, NOW).todayHitRate, null)

  await withRoot(async (root) => {
    const storePath = path.join(root, 'usage.json')
    const recorder = createUsageRecorder({ storePath, flushDelayMs: 60000, now: () => NOW })
    recorder.record({ provider: 'p', model: 'm', usage: { outputTokens: 5 } })
    await recorder.flush()
    let result = await readSelfUsage({ storePath, now: NOW })
    assert.equal(result.today.output, 5)
    assert.equal(result.today.total, 5)
    assert.equal(result.today.calls, 1)
    assert.equal(result.todayHitRate, null)
    assert.equal(result.weekHitRate, null)
    assert.equal(result.days[0].hitRate, null)

    recorder.record({ provider: 'p', model: 'm', usage: { inputTokens: 5 } })
    await recorder.flush()
    result = await readSelfUsage({ storePath, now: NOW })
    assert.equal(result.todayHitRate, 0)
    assert.equal(result.weekHitRate, 0)
    await recorder.dispose()
  })
})

test('第三方账本补缺：只并入自建账本里不存在的日期，已有日期以自建为准（不重复计数）', async () => {
  await withRoot(async (root) => {
    const storePath = path.join(root, 'usage.json')
    await writeFile(storePath, JSON.stringify({ v: 1, days: {
      '2026-11-28': { p: { m: { inputTokens: 1, cacheReadTokens: 3, outputTokens: 0, cacheWriteTokens: 0, calls: 1 } } },
    } }))
    const fallbackDays = {
      '2026-11-27': { p: { m: { inputTokens: 100, cacheReadTokens: 100, outputTokens: 0, cacheWriteTokens: 0, calls: 1, cost: 0.5 } } },
      // 与自建同一天：整份丢弃
      '2026-11-28': { p: { m: { inputTokens: 1000, cacheReadTokens: 1000, outputTokens: 0, cacheWriteTokens: 0, calls: 1 } } },
      'garbage': { p: { m: { inputTokens: 7, cacheReadTokens: 7, outputTokens: 0, cacheWriteTokens: 0, calls: 1 } } },
    }

    const alone = await readSelfUsage({ storePath, now: NOW })
    assert.equal(alone.week.calls, 1)
    assert.equal(alone.week.input, 1)

    const merged = await readSelfUsage({ storePath, now: NOW, fallbackDays })
    // today 只来自自建
    assert.deepEqual(merged.today, { input: 1, output: 0, cacheRead: 3, cacheWrite: 0, total: 4, calls: 1, cost: 0 })
    approx(merged.todayHitRate, 0.75)
    // week = 自建今天 + 第三方补的昨天（第三方条目的 cost 原样保留）
    assert.deepEqual(merged.week, { input: 101, output: 0, cacheRead: 103, cacheWrite: 0, total: 204, calls: 2, cost: 0.5 })
    approx(merged.days[1].hitRate, 0.5)
    // since 始终是自建账本的最早日期，不受第三方影响
    assert.equal(merged.since, '2026-11-28')
  })
})

test('落盘失败：flush 不 reject、只警告一次，且不卡死串行队列（路径修好后记录不丢）', async () => {
  await withRoot(async (root) => {
    // 父路径是个普通文件：mkdir 必然失败
    const blocker = path.join(root, 'file')
    await writeFile(blocker, 'not a dir')
    const storePath = path.join(blocker, 'usage.json')

    const warnings = []
    const originalWarn = console.warn
    console.warn = (...args) => warnings.push(args.join(' '))
    try {
      const recorder = createUsageRecorder({ storePath, now: () => NOW })
      recorder.record({ provider: 'p', model: 'm', usage: { inputTokens: 1 } })
      assert.equal(await recorder.flush(), false)
      recorder.record({ provider: 'p', model: 'm', usage: { inputTokens: 2 } })
      recorder.record({ provider: 'p', model: 'm', usage: { inputTokens: 4 } })
      assert.equal(await recorder.flush(), false)
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], /self usage ledger skipped/)

      // 修好路径：队列继续工作，失败期间的记录都还在内存里
      await rm(blocker)
      await mkdir(blocker)
      assert.equal(await recorder.flush(), true)
      await recorder.dispose()
    } finally {
      console.warn = originalWarn
    }
    const result = await readSelfUsage({ storePath, now: NOW })
    assert.equal(result.today.calls, 3)
    assert.equal(result.today.input, 7)
  })
})
