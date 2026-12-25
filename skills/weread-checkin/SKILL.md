---
name: weread-checkin
description: >-
  微信读书每日阅读打卡：使用本机保存的微信读书登录 Cookie，按 30 秒一次向官方阅读接口上报阅读时长；
  配置官方 API Key 后，还能读取当日有效阅读时长、只补到每日目标、完成后前后比对验证，并可只读查询今日阅读状态。
  当用户说「微信读书打卡」「微信读书签到」「帮我补阅读时长」「今天微信读书读了多少 / 还差多少分钟」
  「继续打卡 / 一直打卡」，或要求每天定时自动打卡时使用。遵循 Agent Skills (SKILL.md) 开放格式，
  不依赖 DSH；Claude Code、Codex、Cursor、OpenCode、Cline、Gemini CLI、DSH 等支持技能的 Agent，
  以及任何能执行 Node.js 20+ 的 Agent 均可使用。
license: MIT
compatibility: Node.js >= 20（内置 fetch，零 npm 依赖）；跨平台；官方 API Key 可选
metadata:
  version: "1.0.0"
  source: https://github.com/zhangyxx1996/dsh-weread-checkin
---

# 微信读书每日打卡（weread-checkin）

这是一个**自包含、可移植**的技能：只有一个 `SKILL.md` 和一个零第三方依赖的 Node.js 脚本
`scripts/weread-checkin.mjs`。把整个 `weread-checkin/` 目录拷到任意支持技能的 Agent 里即可用；
不支持技能的 Agent 也可以直接运行脚本。

> 非官方自动化：接口与签名逻辑来自对微信读书网页端的实测，可能随时变动；存在账号风险，
> 仅供个人学习研究，请自行评估。**不要向任何人索要或回显 Cookie / API Key**，也不要提交到仓库。

## 能力与边界

| 能做 | 说明 |
|---|---|
| 每日打卡 | 每 30 秒上报一次阅读时长，一轮 10 分钟 ≈ 上线 10 分钟；服务端以当天有效阅读 ≥ 5 分钟记为一个打卡天 |
| 智能补差 | 配置官方 API Key 后读取今日有效秒数，只补到每日目标（默认 10 分钟，可配置），已达标则直接跳过 |
| 前后验证 | 上报前后各读一次官方统计，比对今日秒数增量；增量 > 0 才算 `verified:true` |
| 只读查询 | `--status` 查看今日有效阅读秒数、阅读天数、距目标还差多少 |
| 自动续期 | `wr_skey` 失效（-2012/-2013/401）时自动调续期接口，新 skey 写入本地状态 |

**不包含**：插件的 DSH 面板、设置页、日历、书架、笔记、书评等 UI/统计功能；不内置扫码登录或浏览器抓包，
Cookie 需要用户先准备好一次。这些辅助功能不属于每日打卡的核心，其他 Agent 可用官方 skills 或自行实现。

## 安装：拷目录，无需 npm install

前提：本机有 **Node.js ≥ 20**（脚本只用内置模块），`node --version` 可用。安装位置（按你的 Agent 文档为准）：

| Agent | 放置位置 |
|---|---|
| DSH | `~/.dsh/skills/weread-checkin/`（即 `$DSH_HOME/skills/weread-checkin/`） |
| Claude Code | `~/.claude/skills/weread-checkin/`（个人）或项目的 `.claude/skills/weread-checkin/` |
| Codex CLI / 通用 Agent Skills 客户端 | `~/.agents/skills/weread-checkin/`，部分版本也认 `~/.codex/skills/weread-checkin/` |
| 其他 | 该 Agent 的技能目录；若不支持 SKILL.md，直接把本文档给它并运行下面命令即可 |

安装后目录应包含：`SKILL.md`、`LICENSE`、`scripts/weread-checkin.mjs`。不需要安装依赖、不需要改 PATH。

## 凭据配置（一次性，用户自己在本机完成）

**推荐位置**：`~/.weread-checkin/credentials.json`
（Windows：`%USERPROFILE%\.weread-checkin\credentials.json`），UTF-8 JSON：

```json
{
  "cookie": "wr_skey=...; wr_vid=...; wr_rt=...; ...",
  "apiKey": "wrk-...",
  "goalMinutes": 10,
  "minutes": 10
}
```

- `cookie`（必需）：浏览器打开 <https://weread.qq.com/> 并登录后，F12 → Network → 过滤 `read` →
  找到 POST `https://weread.qq.com/web/book/read` → 右键 **Copy as cURL (bash)**。把整段 cURL 或
  仅 `Cookie:` 请求头的值填进 `cookie` 都可以。
  - 用整段 cURL 时，脚本会自动提取 Cookie，并尝试把 `--data-raw` 的请求体作为上报模板（`base`）；
    解析不到模板也没关系，会回退到内置模板（实测可用，普通用户无需抓包）。
- `apiKey`（可选，强烈建议）：形如 `wrk-xxxxx`，从**微信读书官方 skills**处获取。有了它才能：
  ① `--status` 查询；② 打之前只补差额；③ 打卡后验证时长是否真的计入。
  没有它也能上报：按 `minutes`（默认 10 分钟）跑一轮，但**不读进度、不验证**。
- `goalMinutes`（可选，默认 10）：每日目标分钟数（1–1440）。
- `minutes`（可选，默认 10）：单次/每轮上限分钟数（0.5–1440）；默认补差与 `--force` 都以它为上限。
- 生成 cookie 后**不要在别的浏览器/设备重新扫码登录**，否则原 Cookie 会提前失效。
- 建议收紧权限：macOS/Linux 执行 `chmod 600 ~/.weread-checkin/credentials.json`；Windows 放在个人用户目录即可。
- **不要让用户把 Cookie 或 API Key 直接粘贴到对话正文里**；让用户在本机编辑该文件。若用户已经贴出，不要复述。

### 复用 DSH 已有凭据（免重配）

如果本机已安装并配置过 DSH 插件 `dsh-weread-checkin`，脚本会自动查找并复用其凭据文件：
`$DSH_PROFILE_DIR/weread-credentials.json`、`$DSH_HOME/weread-credentials.json`、
`~/.dsh/weread-credentials.json`、`~/.dsh/profiles/*/weread-credentials.json`（取最新）。
无需重新粘贴 Cookie，也无需打开 DSH。插件本身仍保持独立，本技能不读写它的设置与状态。

### 优先级与可选环境变量

1. 凭据文件：`--credentials <路径>` > 环境变量 `WEREAD_CREDENTIALS` > `~/.weread-checkin/credentials.json` >
   自动发现的 DSH 凭据文件。
2. 单个字段：**文件里的值优先**；环境变量只在对应字段缺失时兜底：
   `WEREAD_COOKIE`（整段 Cookie/cURL）、`WEREAD_API_KEY`（`wrk-` 开头）。
3. 分钟数：`--goal N` / `--minutes N`（CLI）> `WEREAD_GOAL_MINUTES` / `WEREAD_MINUTES` > 文件 `goalMinutes` / `minutes` > 默认 10。
4. `WEREAD_CHECKIN_HOME` 可把数据目录从 `~/.weread-checkin` 改到别处（状态文件也随之移动）。

不要跨机器共享凭据；日志、截图和对话里都不要出现 Cookie/API Key（本脚本输出的 JSON 不含它们）。

## Agent 执行指引

在**技能所在目录**运行脚本（不是用户的任意工作目录）；若当前目录不是技能目录，用脚本的绝对路径。
Agent 调用一律加 `--json`，解析 stdout 的 JSON。下列命令省略了前缀 `node scripts/weread-checkin.mjs`。

| 用户意图 | 运行命令（加 `--json`） | 要点 |
|---|---|---|
| 今天读了多少 / 还差多少 / 达标了吗 | `--status --json` | 只读；需要 API Key，否则退出码 2 |
| 微信读书打卡 / 签到 / 补一下阅读时长 | `--json` | 默认智能模式：先查、只补差额、后验证 |
| 指定时长，例如“帮我打卡 5 分钟” | `--minutes 5 --json` | 显式分钟数**覆盖目标差额**，即使今日已达标也上报 |
| 今天目标不同，例如“今天目标 30 分钟” | `--goal 30 --json`（可与 `--minutes` 并用） | 只影响本次进程 |
| 已达标还要再跑一轮 / 强制补 | `--force --json` | 忽略已达标，按配置的 `minutes`（默认 10）跑一轮 |
| 继续打卡 / 一直打卡，直到用户说停 | 循环调用 `--force --json`（或 `--minutes <每轮分钟> --force --json`） | 每轮结束看 JSON；用户叫停或退出码非 0 即停止；不要并发多轮 |
| 先看看会发生什么 | `--dry-run --json` | 只校验凭据+可选读官方统计，**绝不上报**；适合首次配置后自检 |

### 超时：必须给足，否则会被截断

默认 10 分钟目标是 20 次上报，每 30 秒一次，加验证 ≈ **10 分钟**。Agent 的 shell/command 工具默认超时往往只有 2 分钟，
**必须显式把超时设 ≥ 目标分钟数 × 60 秒 + 120 秒**（默认建议 **900000 毫秒 / 15 分钟**；
`--minutes 30` 至少 `2100000` 毫秒）。如果工具不能设这么长，就用 Agent 自己的后台任务机制运行并等待完成，
例如把 stdout 重定向到 `~/.weread-checkin/last-run.json`，不要在中途杀掉进程；被杀会丢最终 JSON，且可能已上报一部分。

### 并发：同一个账号一次只跑一个实例

脚本没有跨进程锁（与原插件一样只在进程内防重入）。同一账号不要同时手动打卡和后台/计划任务同时跑；
“继续打卡”也要上一轮结束后再调下一轮。不同账号没有此限制。

### 必须如实报告，不能“假成功”

按退出码 + JSON 判定，不要只看进程是否结束：

- `exit 0` 且 `verified:true` 且 (`dToday > 0` 或 `alreadyDone:true`)：已确认。告诉用户今日阅读增量秒数和当前累计时长。
- `exit 0` 且 `verified:false`：请求被接受，但**未验证是否计入**（未配 API Key，或官方统计暂时取不到）。
  必须明确说“已上报约 N 分钟，但未验证”，建议配置 API Key，**不要说“已确认打卡成功”**。
- `exit 0` 且 `stopped:true`：运行被中断；根据 `done` 说明已上报一部分，不要当成完整执行。
- `exit 1` 或 `ok:false`：失败。直接给出 `reason` 和 `errors`（例如 Cookie 失效、上报被拒、上报被接受但时长没涨）。
- `exit 2`：参数或凭据配置问题；按 `reason` 指引用户修正，不要原样重试。
- `alreadyDone:true`：今日已达标，本轮没有上报（`done:0`）；告诉用户当前有效阅读秒数即可。
- `goalReached` 是“今日秒数 ≥ 每日目标”的比较；服务端记打卡天的口径是 **当日有效阅读 ≥ 300 秒（5 分钟）**。
  若用户把 `--goal` 调得低于 5 分钟，即使 `goalReached:true` 也未必算打卡天，汇报时请说明。

### 返回 JSON 字段速查

| 字段 | 含义 |
|---|---|
| `ok` | 总结果：已达标跳过、上报成功、或已验证增长时为 `true`；**`ok:true` 不等于已验证** |
| `mode` | `topup` 补差额 / `default` 无官方统计按默认 / `explicit` 显式分钟 / `force` 强制 / `already` 已达标 / `dry-run` 预演 / `status` 查询 |
| `alreadyDone` | 今日已达标、未上报（`done:0`） |
| `done` / `plannedReports` | 本轮被接受的上报次数 / 计划次数 |
| `minutes` | 实际被接受次数折算的分钟数（每次 30 秒，保留 1 位小数） |
| `targetMinutes` | 本轮计划补的分钟数（`already` 时为 0） |
| `beforeSec` / `todaySec` | 上报前 / 后官方当日有效阅读秒数；无 API Key 或取不到时为 `null` |
| `dToday` | 官方统计增量（秒）：`>0` 生效；`0` 表示被接受但没涨（此时 `ok:false`）；`null` 未验证 |
| `goalMinutes` / `goalReached` | 本次目标分钟数 / 是否达标（`null` 表示未知） |
| `readDays` | 官方阅读天数，未知为 `null` |
| `verified` | 是否拿到了前后两次官方统计并算出增量（`dToday !== null`） |
| `skeyRefreshes` | 自动续期次数（续期后同一次上报会重试，不重复计数） |
| `stopped` | 是否被 SIGINT/SIGTERM 或 AbortSignal 中断 |
| `warnings` / `errors` / `reason` | 提示列表 / 错误列表 / 结论或失败原因（验证成功时可能没有 `reason`） |

`--status` 的 JSON：`{ok, mode:"status", todaySec, minutes, readDays, goalMinutes, goalReached, goalRemainingSec}`。
`--dry-run` 的 JSON：`mode:"dry-run"`，含 `alreadyDone`、`plannedReports`、`targetMinutes`、`beforeSec`、`warnings` 等；
`done` 恒为 0 且不访问上报接口（配置了 API Key 时只读一次官方统计）。

**退出码**：`0` 帮助/版本/预演/查询成功/已达标/`ok:true`；`1` 打卡失败或查询失败；`2` 参数或凭据错误（含 `--status` 缺 API Key）。
加 `--json` 时，失败也会在 stdout 输出 `{"ok":false,"reason":"...","errors":[...]}`；不加时错误写到 stderr。

## 工作原理（排障时参考）

1. **上报**：每 30 秒 POST 一次 `https://weread.qq.com/web/book/read`，请求体含模板字段 + `ct/rt/ts/rn/sg/s`；
   `sg` 为 `sha256(ts+rn+内置KEY)`，`s` 为按字段排序 URL 编码后的 `calHash`（与 DSH 插件 `weread-api.js` 逐字节一致）。
   成功响应必须含 `succ` 与 `synckey`（`succ:1` 单独不够）。
2. **修复**：有 `succ` 但无 `synckey` 时，POST `/web/book/chapterInfos`（`bookIds:["3300060341"]`）修复，等 5 秒后重试同一次；
   连续 3 次修复失败则中止并报错。
3. **续期**：鉴权失败码 `-2012/-2013` 或 HTTP 401 时，POST `/web/login/renewal`（`{"rq":"/web/book/read","ql":true}`，失败再试无 `ql` 的兜底体）；
   取响应 `Set-Cookie` 中 `wr_skey` 的前 8 位作为新值，写入 `~/.weread-checkin/state.json`（只存 `skey`，权限 600）并重试同一次。
   拿不到新 skey 则报 `Cookie 已失效（errCode=...），需要重新抓取`。`wr_skey` 有效期约 90 分钟自动续期，整体登录态约 30 天。
4. **验证**：配置 API Key 时，官方 gateway `https://i.weread.qq.com/api/agent/gateway`，Bearer 鉴权，
   `{"api_name":"/readdata/detail","mode":"weekly","skill_version":"1.0.3"}`；用 `readTimes[今日本地零点 epoch 秒]` 得到今日秒数。
   上报结束后最多读 4 次（首次立即，之后每 5 秒），`dToday = todaySec - beforeSec`。**依赖本机本地时区的“今天”**，系统时间/时区错误会影响统计。
5. **策略**：默认目标 10 分钟、单轮上限 10 分钟。补差额 = `ceil(剩余秒/60 × 2)/2`（向上取整到 0.5 分钟），下限 0.5、上限 `minutes`。
   例：今日已读 4 分钟、目标 10 → 补 6 分钟 → `round(6×60/30)=12` 次上报 ≈ 6 分钟（前一次成功后才等 30 秒，总耗时少 30 秒）。
6. **失败**：网络错误、非鉴权拒绝（`errCode`）、模板失效、Cookie 过期都会进 `errors` 并 `ok:false`；不会伪造成功。

## 定时自动运行（仅当用户明确要求时创建）

**方式 A：用宿主 Agent 的原生计划任务**（推荐）。创建一个每日任务，投递到**独立的新会话**（不要绑定到当前正在聊天的会话，
否则会排队且占用它）。触发时间为本地时间，用户没指定可建议 `08:30` 或 `12:30`。任务提示词模板：

```text
使用 weread-checkin 技能完成今天的微信读书打卡：在技能目录运行
node scripts/weread-checkin.mjs --json，命令超时至少 900000 毫秒；解析 JSON，
若已验证则报告今日有效阅读时长；若未验证或失败，如实说明原因，不要重复盲目重试。
```

- DSH 对应 `schedule_create`，`target` 用 `"new"`（每次新建独立对话，可与用户其他对话并行），
  `rrule` 用 `DTSTART:...` + `FREQ=DAILY`；本技能的自动续期和新 skey 会写回文件，会话结束不影响。
- 其他 Agent：用各自的定时任务/自动化能力，语义相同——独立会话、允许长超时、每天一次。若宿主没有原生调度器，用方式 B。
- 仅当用户明确要求“每天自动打卡/定时打卡”时才创建计划任务；只是问“能不能定时”就先解释，不要擅自创建。

**方式 B：操作系统调度器**（不需要 Agent 在线，凭据必须已写到文件，别依赖 shell 环境变量）：

- Linux / macOS `crontab -e`：`30 12 * * * /usr/bin/env node "$HOME/.dsh/skills/weread-checkin/scripts/weread-checkin.mjs" --json >> "$HOME/.weread-checkin/cron.log" 2>&1`
  （按实际技能安装路径调整；本机时间 12:30 每天跑一次）。
- Windows「任务计划程序」：创建基本任务 → 每天 12:30 → 启动程序选 `node.exe`（`where.exe node` 查全路径）→
  参数填 `"<技能目录>\scripts\weread-checkin.mjs" --json` → 起始于填技能目录。
- 调度器一般不会补跑错过的次数（取决于其设置）；需要补跑请用宿主调度器策略或用户手动再跑一次。

## 常见问题排查

| 现象 | 原因与处理 |
|---|---|
| `未找到微信读书凭据` | 按上面创建 `~/.weread-checkin/credentials.json`，或让脚本能找到 DSH 凭据，或设置 `WEREAD_COOKIE` |
| `Cookie 中缺少 wr_skey` / `Cookie 不完整` | 重新复制已登录网页的完整 Cookie 或整段 cURL（需含 `wr_skey`、`wr_vid`、`wr_rt`） |
| `Cookie 已失效（errCode=-2012/-2013）` | 登录态过期：让用户重新登录 <https://weread.qq.com/> 并按上文更新凭据；不要循环重试 |
| `未配置 WEREAD_API_KEY，未验证时长是否计入` | 上报已被接受但未验证；配置官方 API Key 后再跑 `--status` 确认，或补一次带 Key 的预演/打卡 |
| `打卡未见效：...没有增加（0 秒）` | 接口接受了请求但今日时长没涨：模板可能失效或服务端口径变化；稍后用 `--status` 复查，仍为 0 则让用户按上文重新抓取 `/web/book/read` 的 cURL（带最新 `--data-raw`）更新 `cookie`，并如实告知未成功 |
| `第 N 次被拒绝：errCode=...` | 上报被服务端拒绝；把 errCode 和 msg 原样告诉用户，常见为模板或签名变化，需更新 cURL 模板或等待修复 |
| `连续 3 次未恢复 synckey` | 修复失败/网络异常；确认网络可达 `weread.qq.com`，过一会儿再试，或重新抓取模板 |
| 命令被杀、没有输出 JSON | 工具超时太短或前台会话被关；改用足够的超时/后台任务；先 `--status` 看看已计入多少，再决定是否补跑 |
| `未取到官方统计，无法验证` | API Key 不正确或 gateway 不可用；上报可能已被接受，稍后 `--status` 复查，不要重复大量补报 |
| 想修改默认目标/时长 | 改凭据文件的 `goalMinutes` / `minutes`，或 CLI `--goal N`，或环境变量 `WEREAD_GOAL_MINUTES` / `WEREAD_MINUTES` |

## 文件清单

| 文件 | 作用 |
|---|---|
| `SKILL.md` | 本技能说明与 Agent 操作规范（Agent Skills 开放格式，通用 frontmatter：`name` / `description`，可选 `license` / `compatibility` / `metadata`） |
| `scripts/weread-checkin.mjs` | 全部逻辑：Cookie/cURL 解析、凭据发现、签名上报、自动续期、官方统计验证、CLI 与 JSON 输出；仅使用 `node:` 内置模块 |
| `LICENSE` | MIT，与源仓库 <https://github.com/zhangyxx1996/dsh-weread-checkin> 一致 |

Agent 只需读本文件；不要修改脚本或把凭据写进技能目录。仓库级回归测试（离线假接口）：
`node --test tests/weread-checkin-skill.test.mjs`。
