window.__ModuleLoader__.load({
  id: 'dsh-plugin-quota-watch',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    const OVERVIEW_URL = '/api/quota-watch/overview'
    const REFRESH_URL = '/api/quota-watch/refresh'
    const POLL_MS = 45000
    const PANEL_POLL_MS = 30000

    const USAGE_TAB_ID = 'dsh-plugin-quota-watch.usage'
    const USAGE_KIND = 'quota-watch.usage'

    /* ---------- formatting ---------- */
    function fmtCountdown(sec) {
      if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '—'
      const d = Math.floor(sec / 86400)
      const hh = Math.floor((sec % 86400) / 3600)
      const mm = Math.floor((sec % 3600) / 60)
      if (d > 0) return `${d}天${hh}时`
      if (hh > 0) return `${hh}时${mm}分`
      return `${mm}分`
    }
    function fmtRemain(pct) {
      if (typeof pct !== 'number' || !Number.isFinite(pct)) return '—'
      const remain = 100 - pct
      return `${remain.toFixed(1).replace(/\.0$/, '')}%`
    }
    function fmtMoney(n) {
      return typeof n === 'number' && Number.isFinite(n) ? n.toFixed(2) : '—'
    }
    function fmtTime(epochSeconds) {
      if (typeof epochSeconds !== 'number' || !Number.isFinite(epochSeconds)) return '—'
      const d = new Date(epochSeconds * 1000)
      const p = (x) => String(x).padStart(2, '0')
      return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
    }
    function fmtClock(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—'
      const d = new Date(ms)
      const p = (x) => String(x).padStart(2, '0')
      return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    }
    /** token 数带千分位；非数字写 — */
    function fmtTokens(n) {
      return typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString('en-US') : '—'
    }
    /** 命中率（0–1 小数）→ 整数百分比；无数据写 — */
    function fmtPct(rate) {
      return typeof rate === 'number' && Number.isFinite(rate) ? `${Math.round(rate * 100)}%` : '—'
    }
    /** 命中段圆点：无数据灰 / ≥60% 绿 / 30%–60% 黄 / <30% 红 */
    function hitColor(rate) {
      if (typeof rate !== 'number' || !Number.isFinite(rate)) return COLORS.gray
      if (rate >= 0.6) return COLORS.green
      if (rate >= 0.3) return COLORS.amber
      return COLORS.red
    }
    /**
     * 玻璃主题把 --dsw-alias-bg-layer-* 改成半透明 color-mix，弹层会透出壁纸看不清。
     * 沿祖先链把 backgroundColor 按 alpha 合成到底，得到一个不透明的 rgb() 当底板。
     */
    function opaqueBackdrop(start) {
      const stack = []
      let node = start
      while (node && node.nodeType === 1) {
        const bg = window.getComputedStyle(node).backgroundColor || ''
        const m = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/.exec(bg)
        if (m) {
          const alpha = m[4] === undefined ? 1 : Number(m[4])
          if (alpha > 0) stack.push([Number(m[1]), Number(m[2]), Number(m[3]), alpha])
          if (alpha >= 0.999) break
        }
        node = node.parentElement
      }
      // 最底层先铺一个兜底深色，再从下往上合成
      let r = 24
      let g = 26
      let b = 30
      for (let i = stack.length - 1; i >= 0; i--) {
        const [pr, pg, pb, pa] = stack[i]
        r = pr * pa + r * (1 - pa)
        g = pg * pa + g * (1 - pa)
        b = pb * pa + b * (1 - pa)
      }
      return `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})`
    }

    function errMsg(e) {
      return e instanceof Error && e.message ? e.message : String(e)
    }
    /** 统计口径小字：自建账本已有起始日且不是今天 → 「自 {since} 起…」；否则说明是本插件实时统计 */
    function usageScopeText(usage) {
      const since = usage && usage.ok ? usage.since : null
      if (!since) return '本插件实时统计'
      const d = new Date()
      const p = (x) => String(x).padStart(2, '0')
      const today = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
      return since === today ? '本插件实时统计' : `自 ${since} 起由本插件统计`
    }
    /** fetch + JSON；HTTP 失败、响应非 JSON 或 ok=false 时抛错，由调用方决定是否保留旧数据。 */
    async function requestJson(url, options) {
      const res = await fetch(url, options)
      const data = await res.json()
      if (!res.ok || !data || typeof data !== 'object' || data.ok === false) {
        throw new Error((data && data.error) || `HTTP ${res.status}`)
      }
      return data
    }

    const COLORS = { green: '#34d399', amber: '#fbbf24', red: '#f87171', gray: '#8b949e' }
    // 套餐类型（额度来源方）；Codex / Antigravity 只有窗口重置，没有“到期日”
    const PLANS = { codex: 'ChatGPT Plus', antigravity: 'Google AI Pro', codebuddy: '教师认证', deepseek: '按量付费' }

    const CSS = `
.qw-chip { display:inline-flex; align-items:center; gap:6px; max-width:100%; border:0; border-radius:999px; padding:1px 10px; margin:0; background:transparent; font-family:inherit; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary,#8b949e); cursor:pointer; white-space:nowrap; }
.qw-chip:hover { background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12)); }
.qw-chip:disabled { cursor:default; }
.qw-dot { width:7px; height:7px; border-radius:50%; flex:none; }
.qw-num { color:var(--dsw-alias-label-primary,#d7dde4); font-variant-numeric:tabular-nums; }
.qw-age { opacity:.55; font-variant-numeric:tabular-nums; }
.qw-pop { position:fixed; z-index:9999; width:340px; max-width:calc(100vw - 24px); max-height:min(60vh, 480px); overflow:auto; box-sizing:border-box; background:var(--dsw-alias-bg-layer-2,#1f242b); border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12)); border-radius:10px; padding:10px 12px; box-shadow:0 10px 28px rgba(0,0,0,.35); font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary,#9aa3ad); }
.qw-pop-title { font-weight:600; color:var(--dsw-alias-label-primary,#e6edf3); margin-bottom:4px; }
.qw-pop-sec { margin-top:8px; }
.qw-pop-sec-title { color:var(--dsw-alias-label-primary,#d7dde4); font-weight:600; }
.qw-pop-row { display:flex; justify-content:space-between; gap:12px; }
.qw-pop-row > span:last-child { color:var(--dsw-alias-label-primary,#d7dde4); font-variant-numeric:tabular-nums; text-align:right; }
.qw-pop-foot { margin-top:8px; padding-top:6px; border-top:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.08)); color:var(--dsw-alias-label-tertiary,#8b949e); font-size:11px; }
`

    /* ---------- 右侧栏「额度」页签与会话头入口按钮 ---------- */
    const PANEL_CSS = `
.qw-panel { padding:12px 14px 18px; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary,#9aa3ad); display:flex; flex-direction:column; gap:10px; }
.qw-panel-head { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.qw-panel-title { font-size:14px; font-weight:600; letter-spacing:.2px; color:var(--dsw-alias-label-primary,#e6edf3); }
.qw-panel-head-right { display:flex; align-items:center; gap:8px; }
.qw-panel-time { font-size:11px; color:var(--dsw-alias-label-tertiary,#8b949e); font-variant-numeric:tabular-nums; }
.qw-panel-btn { border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12)); border-radius:7px; padding:2px 10px; margin:0; background:transparent; font-family:inherit; font-size:11px; line-height:16px; color:var(--dsw-alias-label-secondary,#9aa3ad); cursor:pointer; white-space:nowrap; transition:background .15s ease,color .15s ease; }
.qw-panel-btn:hover { background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12)); color:var(--dsw-alias-label-primary,#e6edf3); }
.qw-panel-btn:disabled { opacity:.5; cursor:default; }
.qw-card { border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.09)); border-radius:10px; padding:10px 12px; background:var(--dsw-alias-bg-layer-3,rgba(255,255,255,.03)); display:flex; flex-direction:column; gap:7px; }
.qw-card-head { display:flex; align-items:baseline; justify-content:space-between; gap:8px; }
.qw-card-title { font-size:12px; font-weight:600; color:var(--dsw-alias-label-primary,#d7dde4); }
.qw-card-meta { font-size:11px; color:var(--dsw-alias-label-tertiary,#8b949e); font-variant-numeric:tabular-nums; }
.qw-sub { font-size:10px; letter-spacing:.4px; text-transform:uppercase; color:var(--dsw-alias-label-tertiary,#8b949e); opacity:.9; margin-top:1px; }
.qw-row { display:grid; grid-template-columns:50px minmax(60px,1fr) 40px 86px; align-items:center; gap:8px; }
.qw-row-label { font-size:11px; color:var(--dsw-alias-label-secondary,#9aa3ad); }
.qw-bar { height:6px; border-radius:999px; overflow:hidden; background:var(--dsw-alias-bg-mask-3,rgba(127,127,127,.22)); }
.qw-bar-fill { height:100%; border-radius:999px; transition:width .35s cubic-bezier(.2,.7,.3,1); }
.qw-row-val { font-size:12px; font-weight:600; text-align:right; font-variant-numeric:tabular-nums; color:var(--dsw-alias-label-primary,#d7dde4); }
.qw-row-note { font-size:10px; text-align:right; color:var(--dsw-alias-label-tertiary,#8b949e); font-variant-numeric:tabular-nums; white-space:nowrap; }
.qw-hero { display:flex; align-items:center; justify-content:space-between; gap:8px; margin:2px 0; }
.qw-hero-num { display:flex; align-items:center; gap:8px; font-size:26px; line-height:30px; font-weight:650; color:var(--dsw-alias-label-primary,#e6edf3); font-variant-numeric:tabular-nums; }
.qw-hero-label { font-size:11px; color:var(--dsw-alias-label-tertiary,#8b949e); text-align:right; }
.qw-grid { display:grid; grid-template-columns:1fr 1fr; gap:8px 16px; }
.qw-stat { display:flex; flex-direction:column; gap:1px; }
.qw-stat-label { font-size:10px; letter-spacing:.3px; color:var(--dsw-alias-label-tertiary,#8b949e); }
.qw-stat-val { font-size:15px; line-height:20px; font-weight:600; color:var(--dsw-alias-label-primary,#d7dde4); font-variant-numeric:tabular-nums; }
.qw-spark { display:flex; align-items:flex-end; gap:5px; height:38px; margin-top:4px; padding-bottom:2px; border-bottom:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.09)); }
.qw-spark-col { flex:1; display:flex; flex-direction:column; justify-content:flex-end; height:100%; gap:2px; }
.qw-spark-bar { width:100%; border-radius:3px 3px 0 0; }
.qw-spark-day { font-size:9px; text-align:center; color:var(--dsw-alias-label-tertiary,#8b949e); }
.qw-panel-foot { display:flex; justify-content:space-between; gap:8px; font-size:11px; color:var(--dsw-alias-label-tertiary,#8b949e); }
.qw-panel-note { font-size:10px; line-height:15px; color:var(--dsw-alias-label-tertiary,#8b949e); opacity:.85; }
.qw-panel-dot { width:8px; height:8px; border-radius:50%; flex:none; }
.qw-tab-title { font-size:12px; line-height:18px; color:inherit; }
.qw-panel-error { display:flex; align-items:center; gap:6px; font-size:11px; color:var(--dsw-alias-label-primary,#e6edf3); }
`

    function QuotaWatch() {
      const [view, setView] = useState(null)
      const [busy, setBusy] = useState(false)
      const [hover, setHover] = useState(false)
      const [anchor, setAnchor] = useState(null)
      const retryAfter = useRef(0)
      const chipRef = useRef(null)
      const closeTimer = useRef(0)

      const openHover = () => {
        clearTimeout(closeTimer.current)
        const el = chipRef.current
        if (el) {
          const rect = el.getBoundingClientRect()
          setAnchor({ left: rect.left, top: rect.top })
        }
        setHover(true)
      }
      const scheduleClose = () => {
        clearTimeout(closeTimer.current)
        closeTimer.current = setTimeout(() => setHover(false), 250)
      }
      const cancelClose = () => clearTimeout(closeTimer.current)

      const load = async (manual) => {
        if (manual) setBusy(true)
        try {
          const res = await fetch(manual ? REFRESH_URL : OVERVIEW_URL,
            manual ? { method: 'POST', cache: 'no-store' } : { cache: 'no-store' })
          const data = await res.json()
          setView(data && typeof data === 'object' ? data : { ok: false, error: '响应异常', now: Date.now() })
          const codexBad = !data || data.ok === false || (data.codex && (data.codex.ok === false || data.codex.stale))
          const dsBad = !data || data.ok === false || (data.deepseek && (data.deepseek.ok === false || data.deepseek.stale))
          // 任一路失败时自动补一次强制刷新（限频 30 秒），不用等下一次轮询或手动点击
          if (!manual && (codexBad || dsBad) && Date.now() > retryAfter.current) {
            retryAfter.current = Date.now() + 30000
            setTimeout(() => { load(true) }, 4000)
          }
        } catch {
          setView((prev) => (prev ? { ...prev, now: Date.now() } : { ok: false, error: '无法连接本地额度服务', now: Date.now() }))
        } finally {
          if (manual) setBusy(false)
        }
      }

      useEffect(() => {
        load(false)
        const timer = setInterval(() => load(false), POLL_MS)
        const onVisible = () => { if (document.visibilityState === 'visible') load(false) }
        const onFocus = () => load(false)
        document.addEventListener('visibilitychange', onVisible)
        window.addEventListener('focus', onFocus)
        return () => {
          clearInterval(timer)
          clearTimeout(closeTimer.current)
          document.removeEventListener('visibilitychange', onVisible)
          window.removeEventListener('focus', onFocus)
        }
      }, [])

      const codex = view ? view.codex : null
      const deepseek = view ? view.deepseek : null
      const codebuddy = view ? view.codebuddy : null
      const antigravity = view ? view.antigravity : null

      /* ---- Codex ---- */
      let cxDot = COLORS.gray
      let cxSeg = '获取中…'
      let cxTooltip = 'Codex 额度：正在获取…'
      if (codex && codex.ok) {
        const w = codex.window
        const k = codex.week
        const wPct = w && typeof w.usedPercent === 'number' ? w.usedPercent : null
        const kPct = k && typeof k.usedPercent === 'number' ? k.usedPercent : null
        const stopped = Boolean(codex.limitReached) || (wPct !== null && wPct >= 97) || (kPct !== null && kPct >= 98)
        const caution = (wPct !== null && wPct >= 85) || (kPct !== null && kPct >= 90)
        cxDot = stopped ? COLORS.red : caution ? COLORS.amber : COLORS.green
        // 胶囊里用「5h 剩余/周剩余」两个数，省掉中文标签，宽度只够一眼扫
        cxSeg = `${fmtRemain(wPct)}/${fmtRemain(kPct)}`
        const verdict = stopped ? '已到自动停止线' : caution ? '接近警告线' : '额度充足'
        cxTooltip = `Codex 额度（${verdict}）\n5 小时窗口：已用 ${wPct === null ? '—' : wPct}%，重置 ${fmtCountdown(w && w.resetAfterSeconds)} 后（${fmtTime(w && w.resetAt)}）\n周窗口：已用 ${kPct === null ? '—' : kPct}%，重置 ${fmtCountdown(k && k.resetAfterSeconds)} 后（${fmtTime(k && k.resetAt)}）`
        if (codex.stale) {
          cxDot = COLORS.amber
          cxTooltip += `\n⚠️ 最近一次刷新失败：${codex.error || '未知错误'}。显示的是 ${fmtTime(codex.updatedAt / 1000)} 的数据，稍后自动重试。`
        }
      } else if (codex) {
        cxDot = COLORS.red
        cxSeg = codex.error || '获取失败'
        cxTooltip = `Codex 额度获取失败：${codex.error || '未知错误'}`
      }

      /* ---- DeepSeek / CodeBuddy ---- */
      // 胶囊已不放这两段（窗口一窄就被裁掉），数据只在悬停弹层和右侧栏「额度」页签里展示。

      /* ---- Antigravity（agy） ---- */
      let agDot = COLORS.gray
      let agSeg = '获取中…'
      let agTooltip = 'Antigravity 额度：正在获取…'
      if (antigravity && antigravity.ok) {
        const g = antigravity.gemini || {}
        const o = antigravity.other || {}
        const lows = [g.fiveHourRemaining, g.weeklyRemaining].filter((n) => typeof n === 'number')
        const low = lows.length ? Math.min(...lows) : null
        agDot = low === null ? COLORS.gray : low <= 3 ? COLORS.red : low <= 15 ? COLORS.amber : COLORS.green
        // 胶囊只放 Gemini 池；5h / 周两个窗口都没启用过 → 未启用
        const agEnabled = Boolean(g.fiveHourActive || g.weeklyActive)
        agSeg = !agEnabled
          ? '未启用'
          : `${g.fiveHourActive ? `${g.fiveHourRemaining}%` : '—'}/${g.weeklyActive ? `${g.weeklyRemaining}%` : '—'}`
        const poolText = (p, label) => p.fiveHourActive || p.weeklyActive
          ? `${label}：5h 剩 ${p.fiveHourActive ? p.fiveHourRemaining + '%' : '—'}（${p.fiveHourActive ? fmtCountdown(p.fiveHourResetInSeconds) + '后重置 ' + fmtTime(p.fiveHourResetAt) : '未启用'}）\n      周剩 ${p.weeklyActive ? p.weeklyRemaining + '%' : '—'}（${p.weeklyActive ? fmtCountdown(p.weeklyResetInSeconds) + '后重置 ' + fmtTime(p.weeklyResetAt) : '未启用'}）`
          : `${label}：未启用`
        const verdict = low === null ? '' : low <= 3 ? '（已到 agx 自动停止线）' : low <= 15 ? '（接近 agx 警告线）' : ''
        agTooltip = `Antigravity 额度${verdict}\n${poolText(g, 'Gemini 系')}\n${poolText(o, 'Claude/GPT 系')}\n点击胶囊可强制刷新`
        if (antigravity.stale) {
          agDot = COLORS.amber
          agTooltip += `\n⚠️ 最近一次刷新失败：${antigravity.error || '未知错误'}。显示的是 ${fmtTime(antigravity.updatedAt / 1000)} 的数据，稍后自动重试。`
        }
      } else if (antigravity) {
        agDot = COLORS.red
        agSeg = '获取失败'
        agTooltip = `Antigravity 额度获取失败：${antigravity.error || '未知错误'}（需要已安装 agy 并登录）`
      }

      /* ---- 缓存命中（今天的命中率） ---- */
      const usage = view ? view.usage : null
      const todayHitRate = usage && usage.ok ? usage.todayHitRate : null
      /* ---- DeepSeek / CodeBuddy（紧凑段：只放一个数） ---- */
      let dsDot = COLORS.gray
      let dsSeg = '—'
      let dsTip = 'DeepSeek 余额：正在获取…'
      if (deepseek && deepseek.ok) {
        const sym = deepseek.currency === 'USD' ? '$' : '¥'
        const total = deepseek.totalBalance
        dsDot = typeof total === 'number' && total > 0 ? COLORS.green : COLORS.amber
        dsSeg = `${sym}${fmtMoney(total)}`
        const spend = typeof deepseek.spendToday === 'number' ? deepseek.spendToday : null
        dsTip = `DeepSeek 余额 ${sym}${fmtMoney(total)}${spend === null ? '' : ` · 今日已花 ${sym}${fmtMoney(spend)}`}${deepseek.isAvailable ? '' : '（官方标记不可用）'}`
        if (deepseek.stale) { dsDot = COLORS.amber; dsTip += ' · 刷新失败，显示上次数据' }
      } else if (deepseek) {
        dsDot = COLORS.red
        dsTip = `DeepSeek 余额获取失败：${deepseek.error || '未知错误'}`
      }

      let cbDot = COLORS.gray
      let cbSeg = '—'
      let cbTip = 'CodeBuddy 积分：正在获取…'
      if (codebuddy && codebuddy.ok) {
        const left = codebuddy.remaining
        const monthly = codebuddy.monthlyCredits
        const ratio = typeof left === 'number' && typeof monthly === 'number' && monthly > 0 ? left / monthly : null
        const spent = codebuddy.exhausted
          ? `已用 ${fmtMoney(codebuddy.predictedUsed)} / ${monthly} credits，本月已用完${codebuddy.periodEnd ? `，${codebuddy.periodEnd} 周期结束后重置` : ''}`
          : `剩余 ${fmtMoney(left)} / ${monthly} credits（本月已用 ${fmtMoney(codebuddy.predictedUsed)}）`
        cbDot = codebuddy.exhausted ? COLORS.red : ratio === null ? COLORS.red : ratio >= 0.2 ? COLORS.green : COLORS.amber
        cbSeg = codebuddy.exhausted ? '用完' : `${Math.round(left)}`
        cbTip = `CodeBuddy ${spent}${codebuddy.source === 'server' ? '（服务端口径）' : '（本地估算）'}`
      } else if (codebuddy) {
        cbDot = COLORS.red
        cbTip = `CodeBuddy 额度获取失败：${codebuddy.error || '未知错误'}`
      }

      /* ---- data age ---- */
      const newest = Math.max(
        (codex && typeof codex.updatedAt === 'number' ? codex.updatedAt : 0),
        (deepseek && typeof deepseek.updatedAt === 'number' ? deepseek.updatedAt : 0),
      )
      let ageText = ''
      if (newest > 0) {
        const ageSec = Math.max(0, Math.round((Date.now() - newest) / 1000))
        ageText = ageSec < 60 ? '刚刚' : `${Math.floor(ageSec / 60)}分钟前`
      }

      /* ---- 悬停详情卡 ---- */
      const sym = deepseek && deepseek.ok && deepseek.currency === 'USD' ? '$' : '¥'
      const popSections = []
      if (codex && codex.ok) {
        const w = codex.window
        const k = codex.week
        const wPct = w && typeof w.usedPercent === 'number' ? w.usedPercent : null
        const kPct = k && typeof k.usedPercent === 'number' ? k.usedPercent : null
        popSections.push(h('div', { className: 'qw-pop-sec' },
          h('div', { className: 'qw-pop-sec-title' }, 'Codex 额度'),
          h('div', { className: 'qw-pop-row' }, h('span', null, '5 小时窗口'), h('span', null, `已用 ${wPct === null ? '—' : wPct}% · 剩 ${fmtRemain(wPct)}`)),
          h('div', { className: 'qw-pop-row' }, h('span', null, '重置时间'), h('span', null, `${fmtTime(w && w.resetAt)}（${fmtCountdown(w && w.resetAfterSeconds)}后）`)),
          h('div', { className: 'qw-pop-row' }, h('span', null, '周窗口'), h('span', null, `已用 ${kPct === null ? '—' : kPct}% · 剩 ${fmtRemain(kPct)}`)),
          h('div', { className: 'qw-pop-row' }, h('span', null, '重置时间'), h('span', null, `${fmtTime(k && k.resetAt)}（${fmtCountdown(k && k.resetAfterSeconds)}后）`)),
        ))
      } else if (codex) {
        popSections.push(h('div', { className: 'qw-pop-sec' },
          h('div', { className: 'qw-pop-sec-title' }, 'Codex 额度'),
          h('div', { className: 'qw-pop-row' }, h('span', null, codex.error || '获取失败'))))
      }
      if (deepseek && deepseek.ok) {
        const spendToday = typeof deepseek.spendToday === 'number' ? deepseek.spendToday : null
        popSections.push(h('div', { className: 'qw-pop-sec' },
          h('div', { className: 'qw-pop-sec-title' }, 'DeepSeek API 余额'),
          h('div', { className: 'qw-pop-row' }, h('span', null, '总额'), h('span', null, `${sym}${fmtMoney(deepseek.totalBalance)}`)),
          h('div', { className: 'qw-pop-row' }, h('span', null, '充值 / 赠送'), h('span', null, `${sym}${fmtMoney(deepseek.toppedUpBalance)} / ${sym}${fmtMoney(deepseek.grantedBalance)}`)),
          spendToday !== null ? h('div', { className: 'qw-pop-row' }, h('span', null, '今日已花'), h('span', null, `${sym}${fmtMoney(spendToday)}（本机观测）`)) : null,
        ))
      } else if (deepseek) {
        popSections.push(h('div', { className: 'qw-pop-sec' },
          h('div', { className: 'qw-pop-sec-title' }, 'DeepSeek API 余额'),
          h('div', { className: 'qw-pop-row' }, h('span', null, deepseek.error || '获取失败'))))
      }
      if (antigravity && antigravity.ok) {
        const g = antigravity.gemini || {}
        const o = antigravity.other || {}
        const poolRows = (p, label) => [
          h('div', { className: 'qw-pop-row', key: label + '-5h' }, h('span', null, `${label} 5h`), h('span', null,
            p.fiveHourActive ? `剩 ${p.fiveHourRemaining}% · ${fmtCountdown(p.fiveHourResetInSeconds)}后重置` : '未启用')),
          h('div', { className: 'qw-pop-row', key: label + '-wk' }, h('span', null, `${label} 周`), h('span', null,
            p.weeklyActive ? `剩 ${p.weeklyRemaining}% · ${fmtCountdown(p.weeklyResetInSeconds)}后重置` : '未启用')),
        ]
        popSections.push(h('div', { className: 'qw-pop-sec' },
          h('div', { className: 'qw-pop-sec-title' }, 'Antigravity 额度（agy）'),
          poolRows(g, 'Gemini 系'),
          poolRows(o, 'Claude/GPT 系'),
          h('div', { style: { marginTop: '4px', fontSize: '11px', opacity: 0.7 } }, '服务端 agy -p /usage 值；% 为剩余'),
        ))
      } else if (antigravity) {
        popSections.push(h('div', { className: 'qw-pop-sec' },
          h('div', { className: 'qw-pop-sec-title' }, 'Antigravity 额度（agy）'),
          h('div', { className: 'qw-pop-row' }, h('span', null, antigravity.error || '获取失败'))))
      }
      if (codebuddy && codebuddy.ok) {
        const cal = codebuddy.calibration
        popSections.push(h('div', { className: 'qw-pop-sec' },
          h('div', { className: 'qw-pop-sec-title' }, 'CodeBuddy 额度'),
          h('div', { className: 'qw-pop-row' }, h('span', null, '本月已用'), h('span', null, `${fmtMoney(codebuddy.predictedUsed)} / ${codebuddy.monthlyCredits}`)),
          h('div', { className: 'qw-pop-row' }, h('span', null, '本地记录已用'), h('span', null, fmtMoney(codebuddy.usedCredits))),
          h('div', { className: 'qw-pop-row' }, h('span', null, '剩余'), h('span', null, fmtMoney(codebuddy.remaining))),
          h('div', { className: 'qw-pop-row' }, h('span', null, '调用 / 会话'), h('span', null, `${codebuddy.calls} / ${codebuddy.sessions}`)),
          cal && cal.at ? h('div', { className: 'qw-pop-row' }, h('span', null, '校准时间'), h('span', null, cal.at)) : null,
          h('div', { style: { marginTop: '4px', fontSize: '11px', opacity: 0.7 } }, '本地记录推算，权威值看用量页'),
        ))
      } else if (codebuddy) {
        popSections.push(h('div', { className: 'qw-pop-sec' },
          h('div', { className: 'qw-pop-sec-title' }, 'CodeBuddy 额度'),
          h('div', { className: 'qw-pop-row' }, h('span', null, codebuddy.error || '获取失败'))))
      }
      const history = deepseek && deepseek.ok && Array.isArray(deepseek.spendDays) ? deepseek.spendDays : []
      if (history.length > 0) {
        popSections.push(h('div', { className: 'qw-pop-sec' },
          h('div', { className: 'qw-pop-sec-title' }, '近 7 日花费'),
          history.map((day) => h('div', { className: 'qw-pop-row', key: day.date },
            h('span', null, day.date),
            h('span', null, `${sym}${fmtMoney(day.spent)}`)))))
      }

      let popover = null
      if (hover && anchor && typeof document !== 'undefined') {
        const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280
        const left = Math.max(12, Math.min(anchor.left, viewportWidth - 352))
        const above = anchor.top > 360
        const node = h('div', {
            className: 'qw-pop',
            style: {
              left,
              top: above ? anchor.top - 8 : anchor.top + 30,
              transform: above ? 'translateY(-100%)' : 'none',
              // 玻璃主题下别用半透明令牌，直接给合出来的实色
              background: opaqueBackdrop(chipRef.current),
              backdropFilter: 'none',
            },
            onMouseEnter: cancelClose,
            onMouseLeave: scheduleClose,
          },
            h('div', { className: 'qw-pop-title' }, '额度详情'),
            popSections,
            h('div', { className: 'qw-pop-foot' }, `更新于 ${fmtClock(newest)} · 点击胶囊立即刷新`))
        popover = ReactDOM.createPortal(node, document.body)
      }

      return h('div', { className: 'qw-root' },
        h('style', null, CSS),
        h('button', {
          type: 'button',
          className: 'qw-chip',
          ref: chipRef,
          disabled: busy,
          'aria-label': '额度看板：Codex（5h剩余/周剩余）、Antigravity（5h/周）、DeepSeek 余额、CodeBuddy 剩余；点击立即刷新，悬停看明细',
          onMouseEnter: openHover,
          onMouseLeave: scheduleClose,
          onClick: () => { load(true); openHover() },
        },
          h('span', { className: 'qw-dot', style: { background: cxDot }, title: cxTooltip }),
          h('span', { title: cxTooltip }, 'Codex ', h('span', { className: 'qw-num' }, cxSeg)),
          h('span', { className: 'qw-dot', style: { background: agDot }, title: agTooltip }),
          h('span', { title: agTooltip }, 'AG ', h('span', { className: 'qw-num' }, agSeg)),
          h('span', { className: 'qw-dot', style: { background: dsDot }, title: dsTip }),
          h('span', { title: dsTip }, 'DS ', h('span', { className: 'qw-num' }, dsSeg)),
          h('span', { className: 'qw-dot', style: { background: cbDot }, title: cbTip }),
          h('span', { title: cbTip }, 'CB ', h('span', { className: 'qw-num' }, cbSeg)),
          busy
            ? h('span', { className: 'qw-age' }, '· 刷新中…')
            : ageText ? h('span', { className: 'qw-age' }, `· ${ageText}`) : null,
        ),
        popover)
    }

    /* ---------- 右侧栏「额度」页签 ---------- */
    const failedText = (source) => (source && source.error) || '获取失败'

    function UsageTabTitle() {
      // 页签 chip 里的字要小一号，别用面板标题的字号
      return h('span', { className: 'qw-tab-title' }, '额度')
    }

    /** 会话头入口按钮；自带样式，页签没打开时也能正常显示 */
    function UsageOpenButton({ onOpen }) {
      return h(React.Fragment, null,
        h('style', null, PANEL_CSS),
        h('button', { type: 'button', className: 'qw-panel-btn', title: '打开额度与用量面板', onClick: onOpen }, '额度'))
    }

    function UsageTabBody() {
      const [view, setView] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const mounted = useRef(false)

      useEffect(() => {
        mounted.current = true
        // 请求失败保留上次数据，只记一行错误
        const poll = () => requestJson(OVERVIEW_URL, { cache: 'no-store' })
          .then((data) => { if (mounted.current) { setView(data); setError(null) } })
          .catch((e) => { if (mounted.current) setError(errMsg(e)) })
        poll()
        const timer = setInterval(poll, PANEL_POLL_MS)
        return () => {
          mounted.current = false
          clearInterval(timer)
        }
      }, [])

      const refresh = async () => {
        setBusy(true)
        try {
          await requestJson(REFRESH_URL, { method: 'POST', cache: 'no-store' })
          const data = await requestJson(OVERVIEW_URL, { cache: 'no-store' })
          if (mounted.current) { setView(data); setError(null) }
        } catch (e) {
          if (mounted.current) setError(errMsg(e))
        } finally {
          if (mounted.current) setBusy(false)
        }
      }

      const codex = view ? view.codex : null
      const deepseek = view ? view.deepseek : null
      const codebuddy = view ? view.codebuddy : null
      const antigravity = view ? view.antigravity : null
      const usage = view ? view.usage : null
      const sym = deepseek && deepseek.ok && deepseek.currency === 'USD' ? '$' : '¥'
      const anyStale = [codex, deepseek, codebuddy, antigravity].some((source) => source && source.ok && source.stale)
      const newest = Math.max(0, ...[codex, deepseek, codebuddy, antigravity, usage]
        .map((source) => (source && typeof source.updatedAt === 'number' ? source.updatedAt : 0)))

      const afterText = (sec) => (typeof sec === 'number' && Number.isFinite(sec) && sec >= 0 ? `${fmtCountdown(sec)}后` : '—')
      const pctText = (n) => (typeof n === 'number' && Number.isFinite(n) ? `${Math.round(n)}%` : '—')
      const tone = (remain) => (typeof remain !== 'number' ? COLORS.gray : remain <= 3 ? COLORS.red : remain <= 15 ? COLORS.amber : COLORS.green)

      /** 一条额度：标签 + 进度条（按剩余百分比填充）+ 百分比 + 重置提示 */
      const quotaRow = (key, label, remain, note) => h('div', { className: 'qw-row', key },
        h('span', { className: 'qw-row-label' }, label),
        h('div', { className: 'qw-bar' },
          h('div', { className: 'qw-bar-fill', style: { width: `${Math.max(0, Math.min(100, typeof remain === 'number' ? remain : 0))}%`, background: tone(remain) } })),
        h('span', { className: 'qw-row-val' }, pctText(remain)),
        h('span', { className: 'qw-row-note' }, note || ''))

      const card = (key, title, meta, children) => h('div', { className: 'qw-card', key },
        h('div', { className: 'qw-card-head' },
          h('span', { className: 'qw-card-title' }, title),
          meta ? h('span', { className: 'qw-card-meta' }, meta) : null),
        children)

      /* ---- Codex ---- */
      const codexRemain = (win) => (win && typeof win.usedPercent === 'number' ? 100 - win.usedPercent : null)
      const codexCard = codex && codex.ok
        ? card('codex', 'Codex', codex.limitReached ? '已到上限' : '',
            h(React.Fragment, null,
              quotaRow('codex-5h', '5 小时', codexRemain(codex.window), `${afterText(codex.window && codex.window.resetAfterSeconds)}重置`),
              quotaRow('codex-wk', '本周', codexRemain(codex.week), `${afterText(codex.week && codex.week.resetAfterSeconds)}重置`),
              h('div', { className: 'qw-panel-note' }, `套餐 ${PLANS.codex} · 周窗口 ${fmtTime(codex.week && codex.week.resetAt)} 重置`)))
        : card('codex', 'Codex', '', h('div', { className: 'qw-panel-error' }, failedText(codex)))

      /* ---- Antigravity（两个池） ---- */
      const agPool = (p, label, key) => h(React.Fragment, null,
        h('div', { className: 'qw-sub' }, label),
        quotaRow(`${key}-5h`, '5 小时',
          p.fiveHourActive ? p.fiveHourRemaining : null,
          p.fiveHourActive ? `${afterText(p.fiveHourResetInSeconds)}重置` : '未启用'),
        quotaRow(`${key}-wk`, '本周',
          p.weeklyActive ? p.weeklyRemaining : null,
          p.weeklyActive ? `${afterText(p.weeklyResetInSeconds)}重置` : '未启用'))
      const agCard = antigravity && antigravity.ok
        ? card('ag', 'Antigravity', 'agy 服务端值',
            h(React.Fragment, null,
              agPool(antigravity.gemini || {}, 'Gemini 系', 'ag-g'),
              agPool(antigravity.other || {}, 'Claude / GPT 系', 'ag-o'),
              h('div', { className: 'qw-panel-note' },
                `套餐 ${PLANS.antigravity} · 周窗口 ${fmtTime((antigravity.gemini || {}).weeklyResetAt)} 重置`)))
        : card('ag', 'Antigravity', '', h('div', { className: 'qw-panel-error' }, failedText(antigravity)))

      /* ---- CodeBuddy ---- */
      const cbLeft = codebuddy && codebuddy.ok && typeof codebuddy.remaining === 'number' ? codebuddy.remaining : null
      const cbMonthly = codebuddy && codebuddy.ok ? codebuddy.monthlyCredits : null
      const cbPct = cbLeft !== null && cbMonthly ? (cbLeft / cbMonthly) * 100 : null
      const cbExhausted = Boolean(codebuddy && codebuddy.ok && codebuddy.exhausted)
      const cbPlan = `套餐 ${PLANS.codebuddy} · ${cbMonthly || '—'} credits/月` + (codebuddy && codebuddy.ok && codebuddy.periodEnd ? ` · ${codebuddy.periodEnd} 到期` : '')
      const cbScaleNote = codebuddy && codebuddy.ok && codebuddy.source === 'scaled' && codebuddy.scale
        ? `本地估算 ×${codebuddy.scale}`
        : ''
      const cbCard = codebuddy && codebuddy.ok
        ? card('cb', 'CodeBuddy',
            cbExhausted
              ? `已用 ${fmtMoney(codebuddy.predictedUsed)} / ${cbMonthly}`
              : `本月已用 ${fmtMoney(codebuddy.predictedUsed)} / ${cbMonthly}`,
            h(React.Fragment, null,
              h('div', { className: 'qw-hero' },
                h('span', { className: 'qw-hero-num', style: cbExhausted ? { color: COLORS.red } : undefined },
                  cbExhausted ? '已用完' : fmtMoney(cbLeft)),
                h('span', { className: 'qw-hero-label' },
                  cbExhausted ? `剩 0 · ${codebuddy.periodEnd || '下月'} 重置` : `/ ${cbMonthly} credits`)),
              h('div', { className: 'qw-bar' },
                h('div', { className: 'qw-bar-fill', style: { width: `${Math.max(0, Math.min(100, cbPct || 0))}%`, background: tone(cbExhausted ? 0 : cbPct) } })),
              h('div', { className: 'qw-panel-note' }, cbPlan),
              h('div', { className: 'qw-panel-note' },
                cbExhausted
                  ? `${codebuddy.source === 'server' ? '服务端 429 口径' : '本地估算'}：额度已耗尽，BC 调用会直接失败；周期 ${codebuddy.periodStart || '—'} 至 ${codebuddy.periodEnd || '—'}`
                  : `${codebuddy.calls} 次调用 / ${codebuddy.sessions} 个会话 · ${codebuddy.source === 'server' ? '服务端口径' : '本地估算'}${cbScaleNote ? `（${cbScaleNote}）` : ''}`)))
        : card('cb', 'CodeBuddy', '', h('div', { className: 'qw-panel-error' }, failedText(codebuddy)))

      /* ---- DeepSeek ---- */
      const spendToday = deepseek && deepseek.ok && typeof deepseek.spendToday === 'number' ? deepseek.spendToday : null
      const dsCard = deepseek && deepseek.ok
        ? card('ds', 'DeepSeek', deepseek.isAvailable ? '' : '余额不可用',
            h(React.Fragment, null,
              h('div', { className: 'qw-grid' },
                h('div', { className: 'qw-stat' },
                  h('span', { className: 'qw-stat-label' }, '余额'),
                  h('span', { className: 'qw-stat-val' }, `${sym}${fmtMoney(deepseek.totalBalance)}`)),
                h('div', { className: 'qw-stat' },
                  h('span', { className: 'qw-stat-label' }, '今日已花'),
                  h('span', { className: 'qw-stat-val' }, spendToday === null ? '—' : `${sym}${fmtMoney(spendToday)}`))),
              h('div', { className: 'qw-panel-note' }, `套餐 ${PLANS.deepseek} · 余额制，无到期`)))
        : card('ds', 'DeepSeek', '', h('div', { className: 'qw-panel-error' }, failedText(deepseek)))

      /* ---- 缓存命中（全账号今日；页签独占，胶囊不重复） ---- */
      const todayHitRate = usage && usage.ok ? usage.todayHitRate : null
      const hitPct = typeof todayHitRate === 'number' ? todayHitRate * 100 : null
      const days = usage && usage.ok && Array.isArray(usage.days) ? usage.days : []
      const byDate = new Map(days.map((day) => [day.date, day]))
      // 固定 7 个槽位（从 6 天前到今天），没有数据的那天留一根灰底线
      const sparkDays = []
      for (let back = 6; back >= 0; back--) {
        const d = new Date()
        d.setDate(d.getDate() - back)
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
        sparkDays.push({ date: key, day: byDate.get(key) })
      }
      const cacheCard = usage && usage.ok
        ? card('cache', '缓存命中', '今日全部会话',
            h(React.Fragment, null,
              h('div', { className: 'qw-hero' },
                h('span', { className: 'qw-hero-num' },
                  h('span', { className: 'qw-panel-dot', style: { background: tone(hitPct) } }),
                  fmtPct(todayHitRate)),
                h('span', { className: 'qw-hero-label' }, `近 7 日 ${fmtPct(usage.weekHitRate)}`)),
              h('div', { className: 'qw-grid' },
                h('div', { className: 'qw-stat' }, h('span', { className: 'qw-stat-label' }, '缓存读'), h('span', { className: 'qw-stat-val' }, fmtTokens((usage.today || {}).cacheRead))),
                h('div', { className: 'qw-stat' }, h('span', { className: 'qw-stat-label' }, '输入'), h('span', { className: 'qw-stat-val' }, fmtTokens((usage.today || {}).input))),
                h('div', { className: 'qw-stat' }, h('span', { className: 'qw-stat-label' }, '输出'), h('span', { className: 'qw-stat-val' }, fmtTokens((usage.today || {}).output))),
                h('div', { className: 'qw-stat' }, h('span', { className: 'qw-stat-label' }, '合计'), h('span', { className: 'qw-stat-val' }, fmtTokens((usage.today || {}).total)))),
              h('div', { className: 'qw-spark' },
                sparkDays.map(({ date, day }) => {
                  const rate = day && typeof day.hitRate === 'number' ? day.hitRate : null
                  const pct = rate === null ? 3 : Math.max(6, rate * 100)
                  return h('div', { className: 'qw-spark-col', key: date, title: day ? `${date} · ${fmtPct(rate)} · ${fmtTokens(day.total)}` : `${date} · 无数据` },
                    h('div', { className: 'qw-spark-bar', style: { height: `${pct}%`, background: rate === null ? 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,.12))' : tone(rate * 100) } }),
                    h('div', { className: 'qw-spark-day' }, date.slice(8)))
                })),
              h('div', { className: 'qw-panel-note' }, `${usageScopeText(usage)}；输入框左侧那行是 DSH 自带的「当前会话」口径`)))
        : card('cache', '缓存命中', '', h('div', { className: 'qw-panel-error' }, failedText(usage)))

      return h('div', { className: 'qw-panel' },
        h('style', null, PANEL_CSS),
        h('div', { className: 'qw-panel-head' },
          h('span', { className: 'qw-panel-title' }, '额度与用量'),
          h('div', { className: 'qw-panel-head-right' },
            h('span', { className: 'qw-panel-time' }, newest > 0 ? fmtClock(newest) : ''),
            h('button', { type: 'button', className: 'qw-panel-btn', disabled: busy, onClick: refresh }, busy ? '刷新中…' : '刷新'))),
        anyStale ? h('div', { className: 'qw-panel-error' }, '部分数据源刷新失败，显示的是上次成功值') : null,
        error ? h('div', { className: 'qw-panel-error' }, `请求失败：${error}`) : null,
        codexCard,
        agCard,
        cbCard,
        dsCard,
        cacheCard,
        h('div', { className: 'qw-panel-foot' },
          h('span', null, view ? '' : '加载中…'),
          h('span', null, newest > 0 ? `更新于 ${fmtClock(newest)}` : '')))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'quota-watch', order: 10,
        }, QuotaWatch))

        // sidebarRight / sidebarRightTabs 不进顶层 inject：没有右侧栏的 profile
        // 会因此把整个插件停掉，胶囊就消失了。只在下面的 ctx.inject 回调里用。
        ctx.inject(['sidebarRight', 'sidebarRightTabs'], (scope) => {
          scope.effect(() => scope.sidebarRightTabs.register({
            id: USAGE_TAB_ID,
            kind: USAGE_KIND,
            priority: 'extension',
            title: () => '额度',
          }), 'quota-watch: usage tab type')

          scope.effect(() => scope.slots.inject('sidebar.right.pane.tab.title', () => scope.slots.register({
            name: 'sidebar.right.pane.tab.title', key: USAGE_TAB_ID,
          }, UsageTabTitle)), 'quota-watch: usage tab title')

          scope.effect(() => scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register({
            name: 'sidebar.right.pane.tab', key: USAGE_TAB_ID,
          }, UsageTabBody)), 'quota-watch: usage tab body')
        })

        // 打开入口：会话头「额度」按钮；右侧栏服务缺失时这里不会执行，静默不注册
        ctx.inject(['sidebarRight'], (scope) => {
          const OpenUsageButton = () => h(UsageOpenButton, { onOpen: () => scope.sidebarRight.openTab(USAGE_KIND) })
          scope.effect(() => scope.slots.inject('conversation.session.header.actions', () => scope.slots.register({
            name: 'conversation.session.header.actions', id: 'quota-watch-open-usage', order: 60,
          }, OpenUsageButton)), 'quota-watch: open usage button')
        })
      },
    }
  },
})
