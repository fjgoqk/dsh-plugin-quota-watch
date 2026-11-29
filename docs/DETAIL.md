# 额度看板（Quota Watch）

在会话输入框下方（composer dock）显示一个紧凑的额度胶囊：点击立即刷新，悬停查看完整详情。

## 显示内容

- **Codex 额度** — 来自官方接口 `https://chatgpt.com/backend-api/codex/usage`（读取 `~/.codex/auth.json` 的 OAuth 凭据，与 `codex-ops/cx` 同一数据源）
  - 5 小时滚动窗口：剩余百分比 + 重置倒计时
  - 周窗口（7 天滚动）：剩余百分比 + 重置倒计时
  - 状态点：绿 = 充足；黄 = 接近警告线（5h 85% / 周 90%）；红 = 到自动停止线（5h 97% / 周 98%）或 `limit_reached`
- **Antigravity 额度** — 来自官方 CLI `agy -p /usage`（与 `codex-ops/agx` 同一数据源）
  - 两个模型池各显示 5 小时窗口 + 周窗口的**剩余**百分比与重置倒计时：Gemini 系 / Claude+GPT 系（从未用过显示「未启用」）
  - 状态点与 `agx` 闸门一致：黄 = 剩 ≤15%，红 = 剩 ≤3%
  - 每次读取要起一次 `agy` 二进制（2–4 秒），缓存 180 秒；点击胶囊强制刷新
- **胶囊（一行看全）** — Codex 5h/周、Antigravity 5h/周、DeepSeek 余额、CodeBuddy 剩余四段并列；悬停弹层用不透明实色底板（玻璃主题下也清晰）。缓存命中不进胶囊——DSH 自带 composer 左下已有「当前会话」口径，本插件只在「额度」页签给**全账号今日**口径
- **今日缓存命中（页签内）** — 本插件自建账本（`~/.dsh/quota-watch/usage.json`）
  - 胶囊显示今日命中率；阈值：≥60% 绿、30–60% 黄、<30% 红，无数据灰
  - 页签里给缓存读 / 输入 / 输出 / 合计 token 与近 7 日命中率，并标注统计起始日
  - 记账方式：Host 监听 `session/event` 的 `assistant/message`（usage）与 `request/header`（provider/model），去抖 2 秒原子落盘，保留 30 天
- **CodeBuddy 状态** — 有服务端 429 报告时按权威数字显示「已用完 / 已用 X/Y / 周期至 Z」；无报告时用自校准（`本地累计 × 缩放系数`，系数来自最近一次报告，落盘 `~/.dsh/codebuddy-scale.json`）并标注「本地估算」
- **套餐行** — 每张卡片底部一行：`套餐 ChatGPT Plus · 周窗口 … 重置` / `套餐 Google AI Pro · 周窗口 … 重置` / `套餐 教师认证 · 2000 credits/月 · 2026-11-30 到期` / `套餐 按量付费 · 余额制，无到期`
- **右侧栏「额度」页签** — 会话头「额度」按钮打开；卡片式布局：每张卡片一条额度（标签 + 剩余进度条 + 百分比 + 重置倒计时），缓存卡片含今日命中大字、2×2 token 明细、近 7 日mini 柱；支持手动刷新与 30 秒轮询。预览图见 [panel-preview.png](./panel-preview.png)
- **DeepSeek API 余额** — 来自官方接口 `https://api.deepseek.com/user/balance`
  - 总额、充值余额、赠送余额、`is_available`
  - **当日花费**（本机观测）：官方没有当日消费接口，本插件把「今天首次成功观测到的余额」作为基线持久化（`~/.dsh/quota-watch-state.json`），当日花费 = 基线 − 当前余额的累计。余额上涨（充值）不累计，且基线自动上移；跨天自动重置。插件当天未开机时段的花费无法观测。

## 数据与刷新

- 所有接口调用都在本机 Host 进程完成；页面只读取本机接口 `/api/quota-watch/overview`（仅回环地址与已配对设备可访问，密钥不出本机）。
- Host 默认每 60 秒拉取一次；页面每 45 秒读取一次快照，点击胶囊立即触发一次完整刷新。

- Antigravity 的读取独立缓存（180 秒），与 Codex/DeepSeek 的 60 秒轮询解耦，避免频繁拉起 `agy`。

## 配置（可选，写入 profile 的 cordis.patch.yml）

| 字段 | 默认值 | 说明 |
|---|---|---|
| `pollIntervalSec` | 60 | Host 拉取间隔（15–600 秒） |
| `codexAuthPath` | 自动 | Codex `auth.json` 路径；默认依次尝试 `$CODEX_HOME/auth.json`、`~/.codex/auth.json`、当前目录 `.codex-home/auth.json` |
| `deepseekApiKeyEnv` | `DEEPSEEK_API_KEY` | 从 DSH 凭据库或环境变量读取 DeepSeek API key 的变量名 |
| `deepseekApiKey` | 空 | 直接指定 API key（不建议，优先使用 DSH 凭据库） |

示例：

```yaml
- id: quota-watch
  name: 'dsh-plugin-quota-watch'
  config:
    pollIntervalSec: 30
```

## 已知限制

- Codex access_token 过期时显示红色并提示重新登录：终端运行 `codex login` 后执行 `cx auth` 同步即可。
- 非回环的局域网访问仅在设备已配对（remote-web-ui）时放行。
- 阈值与 `codex-ops/CODEX-INTEGRATION.md` 的 cx 闸门保持一致（警告 85/90，停止 97/98）。
