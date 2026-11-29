# 额度看板（dsh-plugin-quota-watch）

给 DeepSeek Harness（DSH）Web/桌面 GUI 用的额度插件：在会话输入框下方一行显示全部额度：**Codex（5h/周）**、**Antigravity（5h/周）**、**DeepSeek 余额**、**CodeBuddy 剩余**；悬停弹层给完整明细，右侧栏另有「额度」页签（缓存命中等深挖数据只在页签里，胶囊不再重复 DSH 自带的当前会话命中率），并支持 **今日花费** 与 **近 7 日花费记录**。

装好后，输入框下方会出现一个小胶囊：

```
● Codex 5h 剩 82% · 周剩 96%   ● DeepSeek ¥26.39 今日 2.98   · 刚刚
```

## 功能

- **Codex 额度**：走官方 `https://chatgpt.com/backend-api/codex/usage`（读取 `~/.codex/auth.json` 的 OAuth token，与 `codex-ops/cx` 同一数据源），显示 5 小时窗口与周窗口的已用/剩余、重置时间与倒计时；状态灯：绿（充足）/ 黄（接近警告线）/ 红（到停止线或接口失败）。
- **Antigravity 额度**：走官方 `agy -p /usage`（Antigravity CLI，与 `codex-ops/agx` 同一数据源），分 **Gemini 系** 与 **Claude/GPT 系** 两个模型池，显示 5h 窗口与周窗口的**剩余**百分比与重置倒计时。状态灯与 `agx` 闸门对齐：剩 ≤15% 黄（警告线）、≤3% 红（自动停止线）；单次读取要起一次 `agy` 二进制（2–4 秒），故缓存 180 秒，手动点击可强制刷新。
- **今日缓存命中（仅在「额度」页签）**：Host 端直接监听会话事件记账（`~/.dsh/quota-watch/usage.json`，原子落盘、保留 30 天），口径 `缓存读 ÷（输入 + 缓存读 + 缓存写）`；胶囊显示今天，页签里另有缓存读/输入/输出/合计 token 与近 7 日命中率。历史日期若第三方 `@linxin666/dsh-usage` 账本有数据则补齐，两边同一天不重复计。
- **一行看全**：胶囊按 `Codex 100%/7%  AG 100%/96%  DS ¥92.89  CB 723` 排布（`5h剩余/周剩余`），每段都带状态点和 title 提示；窄窗口也不会再被裁掉。缓存命中不在胶囊里重复——输入框左下那行「缓存命中 xx%」是 DSH 自带的**当前会话**口径。
- **右侧栏「额度」页签**：会话头「额度」按钮打开，或从右侧栏页签里选；里面按「额度 / 缓存」两组列全量数据（Codex 双窗、Antigravity 双池、CodeBuddy credits、DeepSeek 余额与今日花费、命中率明细），自带刷新与 30 秒轮询。
- **DeepSeek 余额**：走官方 `https://api.deepseek.com/user/balance`，显示总额、充值余额、赠送余额、`is_available`。
- **今日花费**：本机观测法（官方无当日消费接口）——以当天首次观测到的余额为基线，累计余额下降；充值自动重算基线；跨天自动结算。
- **近 7 日花费**：按天持久化到 `~/.dsh/quota-watch-state.json`（保留最近 90 天），悬停卡片里展示最近 7 天。
- **点击强制刷新**：无论 Host 是否正在轮询，点击胶囊都会等当前轮询结束后立刻再拉一次，并显示「刷新中…」。
- **悬停详情卡**：鼠标移到胶囊上弹出详情卡（Codex 两窗口明细、DeepSeek 余额构成、今日已花、近 7 日记录、更新时间）。
- **抗抖动**：请求失败时保留上次成功数据（黄色状态点 + 悬停可见失败原因），约 4 秒后自动补刷；出站请求优先 IPv6、失败回退 IPv4（针对 Clash TUN 等假 IP 网络环境实测有效）。
- **只读回环接口**：页面只读取本机 `/api/quota-watch/overview`（仅回环地址与已配对设备可访问），密钥永远不离开 Host 进程。

## 安装

```bash
# 推荐：直接装 GitHub 仓库
dsh plugin --profile desktop add github:fjgoqk/dsh-plugin-quota-watch

# 或者
dsh plugin --profile desktop add https://github.com/fjgoqk/dsh-plugin-quota-watch.git
```

装完重启 DSH（或刷新 Web 页面）即可在会话输入框下方看到胶囊。

## 配置（可选）

在 profile 的 `cordis.patch.yml` 中：

```yaml
- id: quota-watch
  name: 'dsh-plugin-quota-watch'
  config:
    pollIntervalSec: 60          # Host 拉取间隔（15–600 秒）
    codexAuthPath: ''            # 留空自动：$CODEX_HOME/auth.json → ~/.codex/auth.json → 当前目录 .codex-home/auth.json
    deepseekApiKeyEnv: DEEPSEEK_API_KEY   # 从 DSH 凭据库/环境变量读取的变量名
    deepseekApiKey: ''           # 直接指定 API key（不推荐，优先用凭据库）
    agyBinPath: ''               # 留空自动：$AGY_BIN → ~/.local/bin/agy → /usr/local/bin/agy → homebrew
```

## 数据口径说明

- **今日花费 / 近 7 日花费** 是「本机观测值」：插件运行时按轮询间隔记录余额下降；插件未运行的时段无法观测。余额上涨（充值）不累计为花费，且基线自动上移。
- Codex 的 `used_percent` 为官方权威值；插件显示剩余 = 100 − used。
- CodeBuddy 配额优先读 **CLI 429 额度报告**里的权威数字（形如「已用 2001.87/2000，周期 2026-11-01 至 2026-11-30」），面板会标「服务端口径」；拿不到当期报告时，用最近一次报告的「服务端 used ÷ 同月本地累计」算出缩放系数（实测约 2.6×）并落盘 `~/.dsh/codebuddy-scale.json`，之后按 `本地累计 × 系数` 估算并标「本地估算」；再没有才退回旧校准点。每张卡片底部都写明**套餐类型与到期**（如 `套餐 教师认证 · 2000 credits/月 · 2026-11-30 到期`）。
- 缓存命中数据由本插件自建账本统计（`~/.dsh/quota-watch/usage.json`）；第三方账本 `~/.dsh/dsh-usage/usage-ledger.json` 只用于补历史，停写也不影响今日数据。
- Antigravity 的数值直接来自服务端 `agy -p /usage`，本身就是**剩余**百分比（注意与 Codex 方向相反）；`Claude/GPT 系` 从未用过时重置时间为 1970 纪元，显示「未启用」。
- 失败时显示的是「最近一次成功的数据」，悬停可看到失败原因；恢复后自动更新。

## 依赖与兼容

- DSH `>=0.2.2-rc.3 <0.3.0`（桌面端 / Web 端均可）。
- Codex 需要本机存在 `~/.codex/auth.json`（`codex login` 后自动生成）。
- 缓存命中不需要任何额外依赖（Host 自己记账）。
- Antigravity 额度需要本机装有 Antigravity CLI（`curl -fsSL https://antigravity.google/cli/install.sh | bash`，装到 `~/.local/bin/agy`）并已登录；登录与 Antigravity 桌面端共用钥匙串，桌面端登录过即可，无需单独 `agy` 登录。未装/未登录时该项显示「获取失败」，不影响其他项。
- DeepSeek 需要凭据库或环境变量中的 `DEEPSEEK_API_KEY`。

## 开发

```bash
node --check index.js
node --check client.js
```

源码：`index.js`（Host 轮询 + `/api/quota-watch/overview|refresh` 路由）、`client.js`（输入框下方胶囊 + 悬停详情卡）、`cordis.patch.yml`（插件行）。

## License

MIT
