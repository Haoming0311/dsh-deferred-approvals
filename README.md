# dsh-deferred-approvals（非阻塞审批）

[![npm version](https://img.shields.io/npm/v/dsh-deferred-approvals)](https://www.npmjs.com/package/dsh-deferred-approvals)
[![npm downloads](https://img.shields.io/npm/dm/dsh-deferred-approvals)](https://www.npmjs.com/package/dsh-deferred-approvals)
[![license](https://img.shields.io/npm/l/dsh-deferred-approvals)](https://github.com/Haoming0311/dsh-deferred-approvals/blob/main/LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/Haoming0311/dsh-deferred-approvals)](https://github.com/Haoming0311/dsh-deferred-approvals)
[![dsh plugin](https://img.shields.io/badge/dsh-plugin-4B32C3)](https://awesome-dsh-plugin.com/p/Haoming0311/dsh-deferred-approvals/)


> 🌐 **English below** — [jump to the English version](#english), or open [README.en.md](README.en.md) directly.　中文版在前，英文版在本文末尾。

审批不再阻塞模型：需要用户授权的工具调用会**立即**得到“已挂起、未执行”的结果并记为一个待办
（编号如 `#A1`），模型同一回合继续做其它工作；你随时回来在输入框位置（原生审批样式）的
「待处理审批」卡片里允许 / 拒绝。允许过的调用重试时由宿主自动放行（一次性授权），
也可以选择「本对话允许同类」不再反复问。会话列表里对应对话旁会出现原生审批那样的橙色小点。

## 目录权限扫描说明

插件目录的静态扫描会标出「写文件 / 读文件 / 网络访问 / 环境变量」，逐项对应实际用途：

| 扫描标记 | 实际用途 |
| --- | --- |
| 写文件 / 读文件 | `timed.js` 读取并按需自愈 `cordis.patch.yml`（预设漂移检测，写入 `.tmp` 后原子替换）；不做其它文件读写 |
| 网络访问 | `client.js` 只对同源 `/api/deferred-approvals/*` 发 `fetch`，读取待办与提交决定；`REPO_URL` 仅作用户点击的跳转链接 |
| 环境变量 | `timed.js` 仅读取 `process.env.DSH_INSTALL_ROOT` 定位安装目录 |

无遥测，不读取 `~/.dsh/.credentials.yaml`，不向外部主机发送数据。

## 你可能正卡在这几件事上

- 一条命令在等你点「允许」，模型就停在那儿；你在开会、在走路，整个回合白等。
- 模型想问一句「这个文件要删吗」，又怕把对话卡死，于是自己猜——猜错更贵。

## 装上之后

- 需要授权的调用立刻返回「已挂起、未执行」，模型继续做别的事；你回来一次把几个待办批了，它再接着做。
- 提问最多等 20 秒，超时就继续干活，问题卡片还留在那儿，什么时候答都行。
- 审批带会话归属校验：别的会话批不了你这里的待办；相同参数的并发等待也各自生成待办、分别确认，不共享一次允许。
- 「允许一次」只放行一次对应的调用重试（一次性授权队列，消费即销）；别的会话或之后的同参调用不会白拿授权。

**预期省时（实测）**：近期 210 次 `ask_user_question` 调用里，有 **91 次**被模型自己显式传了更长的 `timeout`（120/180/300/-1 等），把 20 秒定时提问重新变回长时间阻塞；装上这版后，这类调用会在执行前被拒绝并引导去掉参数重试，问题最多等 20 秒就交还回合。审批方面，原来一次授权会让整条回合干等，现在模型并行推进其它子任务——按常见一次等人工 2–10 分钟估算，这段时间里 **约 80% 以上**的纯等待可以拿来继续干活（实际取决于你多久回来批准）。

## 权限边界（关键）

审批是宿主（sandbox / approval 层）的权限，不是对话内容：

- 模型在 `workspace-write` 沙箱下拿不到更宽的权限，只能发起 `sandbox_permissions` 升级请求；
- 插件**只接管原生本来就会发生的审批**：是否要审批完全由原生策略/沙箱决定。会话策略是 `never`
  或原生不需要审批时，插件不介入、不制造审批（`forceAskPolicy` 默认 `false`，绝不擅自改会话策略）；
- 插件拦截该请求并把它挂起，**给工具返回“未执行”**，同时记录待办；
- 唯一的授权来源是**用户在界面上点击**（允许一次 / 本对话允许同类）。宿主据此记录
  “本会话 + 工具 + 参数指纹”的一次性授权；授权只在本会话内有效、只放行一次对应重试、用掉即销、默认 5 分钟过期；
- 模型收到的只是一条**宿主事件通知**（`user/message` 但 `source.kind` 不是 `user`，在 Chat 里
  渲染为上下文行，不是用户气泡）。它只是让模型知道“可以重试了”，**不是授权凭据**；
- 模型自己声明已获批准、或直接重试时，宿主没有匹配的授权就仍然把它重新挂起——
  对话内容无法授予权限。重试时参数指纹必须匹配（`command` 等实际参数一致；
  `justification` / `description` / `timeoutMs` 不参与指纹）。

## 它解决的问题

- 以前：审批请求一出现，整个 turn 停住，模型必须等你点了才继续；你离开几分钟，任务就卡几分钟。
- 现在：审批变成后台待办，模型继续跑其它子任务，或改用不需要提权的做法；你回来再批。
- 你批过的操作：宿主事件通知模型重试原调用，宿主按一次性授权放行（不再弹框）。

## 工作方式

1. **拦截**：在 `approval/request` 瀑布最外层（prepend）拿到请求；台账记下工具名、参数指纹、
   权限级别与理由，立刻给这次调用返回 `rejected`（工具层显示“未执行”，下面第 2 步改写文案）。
2. **改写结果**：`tools/post-execute` 把结果文案换成“已挂起为待办 #A1，不要等待也不要反复重试；
   没有别的事就结束本回合等宿主事件；只有已用其它方式完成才调用 `pending(action="cancel")` 撤销”。
3. **模型继续**：同一个 assistant 回合继续下一步，做其它工作。
4. **用户决定**（输入框位置的原生式卡片，会话列表橙色小点提示）：
   - 允许一次：宿主记一次性授权（指纹匹配、5 分钟内有效、用掉即销）；通知模型重试；
   - 本对话允许同类：宿主记一条会话规则（工具 + 权限级别），之后同类请求直接放行，本次已排队的同类待办一并批准；
   - 拒绝 / 忽略：关掉待办；拒绝会带备注告诉模型换方式，忽略静默作废。
5. **送达（含中断）**：宿主事件消息（`source.kind = 'deferred-approval'`）。模型空闲就 `agent.followup`
   （开新一轮）；模型在跑时——若本会话允许打断（`interruptOnDecision: true`，或 `model` 模式下模型
   自己用 `pending(action="interrupt", value="on")` 打开）且没有工具正在执行（正在长考），先
   `agent.cancel({keepInbox})` **中断当前思考**再投递，决定一做出立刻可见；否则退回
   `agent.steer`（下一步边界送达），避免杀掉运行中的工具。会话不在线则排队到下次恢复。
6. **决定台账**：每次批准/拒绝/忽略/过期/撤销都会记一条“最近决定”；`pending` 的 `cancel`/`list`
   据此给出**确定答复**（“已被用户批准——不要撤销，直接重试”），不再返回含糊的“可能已批准”。
   待办刚被撤销/过期时用户又点了卡片上的按钮（迟到点击），决定仍会被尊重（迟到放行/拒绝）。
   面板同时展示「最近已处理」（`/state` 的 `decided` 字段），你刚点的决定如何处置一目了然。
   **重复点击同一按钮是幂等的**：第二次起直接返回 ok，不重复授权、不重复打扰模型。
   `decide` 请求带 `sessionId` 时校验待办归属，跨会话的误点会被拒绝（旧客户端不带则放行，平滑过渡）。
7. **过期**：待办默认 15 分钟过期，静默作废、不唤醒模型；`pending` 工具可查待办、最近决定和已放行规则。

## 安装

```sh
dsh plugin --profile web add dsh-deferred-approvals
```

（npm 直装即本插件，预构建；从 GitHub 装用 `github:Haoming0311/dsh-deferred-approvals`。）

开发时也可在工作区目录 `plugins/dsh-deferred-approvals` 下，通过 `plugin_manager` 的 `install_bundle`
以该绝对目录为 target 安装。安装后 Client 半会自动加载；Host 半的源码修改需要重启 DSH 才生效
（进程内已 import 的模块不会热替换，除非开启 HMR 源码监听）。

依赖：无。只用 `node:crypto` 与 `ctx` 服务（`tools` / `approval` / `agents` / `systemPrompt`，
可选 `connection`、`typertGateway`）；Client 用 `slots` / `locale` / `uiSession`。

## 配置（写在 profile patch 的这一行 `config` 里，全部可选）

| 键 | 默认 | 含义 |
|---|---|---|
| `ttlMinutes` | `15` | 待办有效期（分钟），到期自动作废 |
| `grantMinutes` | `5` | 「允许一次」的一次性授权有效分钟数 |
| `softCapAway` | `20` | 没有在线客户端时的待办上限；有客户端时不设限 |
| `forceAskPolicy` | `false` | 是否把显式设为 `never` 的根会话策略切回 `ask`。默认不动会话策略：原生不要求审批时插件也不介入 |
| `requireLiveClient` | `true` | 没有在线 Web 客户端时交回原生审批，不做挂起 |
| `excludeTools` | `[]` | 不接管这些工具的审批。默认空：连 `plugin_manager`（装/禁插件）也走挂起，批准后重试一次即可 |
| `interruptOnDecision` | `model` | 用户做出决定时，若模型正在长考（本会话无工具在执行），**要不要中断当前思考立即送达**。`true` 总是打断、`false` 从不打断；默认 `model` 交给模型自己决定（默认不打断，模型需要时用 `pending(action="interrupt", value="on")` 打开、`off` 关回、`clear` 回默认）。有工具在跑时一律不中断，退回下一步边界送达 |
| `allowWaitIntent` | `true` | 是否允许模型选等待档（会话级 `pending(action="wait")` 或单次 `[wait:…]` 标记）。关掉就回到纯挂起 |
| `maxWaitMinutes` | `15` | 限时等待档上限（分钟）；模型写更长的档会被截到这个值。`forever` 不受限 |
| `sweepMs` | `20000` | 过期清理间隔 |
| `lockAskTimeout` | `true` | 锁定 `ask_user_question` 的等待时长：模型显式传 `timeout`（含 `-1`）的调用会在 `tools/pre-execute` 被拒绝并提示去掉参数重试（2026-12-17 增加；实测 91/210 次提问被模型自行改长） |
| `askTimeoutSeconds` | `20` | 锁定的提问等待秒数，需与预设里 `tool-ask-user` 的 `timeout` 一致（默认 20） |

```yaml
- id: deferred-approvals
  config:
    ttlMinutes: 15
    softCapAway: 20
```

未导出 `Config` schema，所以配置不做加载期校验；缺省值见上表。

## 等待档（让模型自己决定要不要等）

默认策略是**不等待**：审批一出现就挂起、立即返回“未执行”，模型继续干活。但有些场景模型确实想盯着这次审批要结果（比如这是它唯一要做的事）——这时它可以自己选等待档，省掉“挂起之后再想一步”的那次模型调用：

| 档位 | 行为 | 模型侧步骤成本 |
|---|---|---|
| `continue`（默认） | 挂起后立即返回“未执行”，模型继续干活 | 2 步（挂起 + 用户决定送达） |
| `2m` / `15m` | 占住这次调用，最多等这么久；用户批准则当场执行 | 按时批准：1 步；超时：2 步 |
| `forever` | 占住这次调用，一直等到用户回复（= 原生阻塞的语义） | 1 步 |

两种指定方式，优先级**单次 > 会话 > 默认**：

- **会话级**：`pending(action="wait", value="continue" | "2m" | "15m" | "forever")`，设一次对本会话后续所有审批生效；`pending(action="list")` 会回显当前策略。
- **单次调用**：在 `justification` 里写 `[wait:2m]` / `[wait:15m]` / `[wait:forever]` / `[wait:continue]`（也接受 `90s`、`10m`）。标记会从审批卡片的展示文案里剥掉，也不参与参数指纹。

限时等待超时后，工具结果是“等待超时、未执行”，并给模型三个选项：用相同参数重试并标 `[wait:forever]`、先做别的（待办仍在后台，用户批准后照样通知）、`pending cancel` 撤销。超时的待办**保持 pending**（不会被过期清理误杀），用户之后批准仍走“一次性授权 + 让模型重试”。

等待中的待办在面板上显示“模型正在等你 · 剩约 N 分钟”；有等待中的待办不会被新请求的软上限挤掉，也不会被 ttl 提前作废。`allowWaitIntent: false` 可整体关掉这个能力。

> 2026-12-17 优化：`[审批已挂起]` 的即时提示里也明确告诉模型“关键路径拿不到结果就 `pending(action="wait", value="2m")` 后重试，或对支持 justification 的工具写 `[wait:2m]`”，不再让模型只能从系统提示的远处翻到等待档；`ask_user_question` 显式传 `timeout` / `-1` 会被拒绝（问题不会发出），去掉参数重试即可，`lockAskTimeout: false` 可恢复模型自选时长。

## 已知限制

- **待办只在 Host 内存里**：DSH 重启后丢失（审批本来就是一次性的；已执行的结果仍在会话日志里）。
- **需要 `ask` 策略 + 在线 Web 客户端**：策略为 `never` 时审批服务在瀑布之前就拒绝，插件收不到，
  也就是原生不要求审批时插件不介入；插件默认不修改会话策略，不改子代理。
- **重试匹配依赖参数指纹**：`command` 等实际参数一致才算同一次调用；模型改了命令会重新挂起（这正是
  权限边界的体现，不是缺陷）。
- **同参数不共享待办**：并发等待的相同参数调用各自有一条待办与独立确认；同一会话多次「允许一次」会按次数排队一次性授权，每次只消费一次。
- **批准后不自动执行**：由模型核对后重试原调用（保证工具调用仍出现在会话日志与 UI 里）；若模型已用其它
  方式完成，它会按提示撤销授权、不重复执行。
- **中断只发生在“纯长考”时**：本会话有工具在执行时不中断（避免杀掉运行中的命令），决定退回到
  下一步边界送达；被中断的思考会以 interrupted 消息保留在历史里。`interruptOnDecision: model` 时
  打断与否由模型自己定（默认不打断），模型侧的选择只存 Host 内存，重启后回到默认。
- **不接管的问题**：`ask_user_question` 仍是原生的定时模式（见 DSH 的 `tool-ask-user` 配置）。
- 原生审批审计只为“挂起”记一条 rejected；真正的批准记录在插件内存（v1 未落盘）。

## 验证状态


- Host：语法、插件行激活、`pending` 工具注册、`/api/deferred-approvals/*` 路由注册；挂起→批准→一次性放行
  的链路用 Node mock 全覆盖测试通过（含“换 description 重试不会放行”的负例）。
- **回归测试在仓库里**：`node test/run.mjs`（零依赖，Node ≥18，退出码 0 = 全过）。当前 76 项断言：
  挂起改写、决定送达三分支（中断/steer/followup）、指纹放行、决定台账确定答复、迟到放行与迟到拒绝、
  **双击幂等**、**跨会话 sessionId 拒绝**、`/state` 暴露 `decided`、同类规则批量批准与自动放行、
  **`interruptOnDecision: model` 的模型侧开关**（默认不打断 / 开启后中断 / 关回 steer / 固定值不可覆盖）、
  **等待档**（单次标记覆盖会话策略、内联放行不投递宿主事件、超时文案与重试、forever、等待中取消）。
- 2026-11-26 增量：等待档（`pending(action="wait")` + `[wait:…]` 标记）——模型可以选 `continue` / `2m` /
  `15m` / `forever`，选了等待档就在同一次工具调用里拿到结果，省掉“挂起后再想一步”的完整上下文；超时后
  返回“等待超时、未执行”，由模型决定继续等（`forever`）、先做别的或撤销。
- 2026-11-05 增量：长考时批准→中断思考立即送达（`interruptOnDecision`，默认开）、有工具执行时不中断
  退回 steer、`pending cancel` 对已批准待办返回“不要撤销”、撤销/过期后的迟到批准与迟到拒绝（含撤销
  既有放行）、idle 直接 followup、list 展示最近决定。
- Client：`conversation.composer` 插槽已注册（priority 2）、旧浮层已移除、会话状态点复用原生 `approval`
  状态；视觉与交互以实际页面为准（本机无浏览器自动化）。
- 待重启验证：宿主事件通知渲染为上下文行（而非用户气泡）、侧边栏橙色小点、输入框位置卡片。


## 定时提问（原 dsh-timed-questions，已合并）

同一个 bundle 还把 standard 预设里的 `ask_user_question` 切成 **timed 模式**：

- 模型提问后最多等 `timeout` 秒（默认 20）；超时返回 `{pending:true, callId}`，模型继续干活；
- 问题卡片保留，随时可答；回答作为用户消息送回模型（在跑就下一步收到，空闲就开新一轮）；
- 单次调用可用 `timeout` 覆盖默认值，`-1` 表示这次必须等到回答；
- 这是 DSH 内置能力（`@deepseek-ai/dsh-tool-ask-user` 的 `mode: timed`），本包只负责配置到预设。

生效范围：**新会话**。已存在的会话沿用启动时的预设组合，需要新开一个对话。

### 升级 DSH 后

`cordis.patch.yml` 是对 standard 预设的整份覆盖（patch 的 `config` 是整块替换），DSH 升级后这份
副本可能过时。插件启动时会自动对比官方预设与本地副本，发现漂移就重新生成（保留 `mode: timed`
与 `timeout`），并提示需要重启后新会话才生效；也可手动：

```powershell
node check-preset-drift.mjs --regenerate
```

### 卸载

`plugin_manager` 的 `remove_bundle`（target 为 `dsh-deferred-approvals`）：审批与定时提问一起恢复原生行为。

## 维护者：发布流程

发布到 npm、用 GitHub API 提交源码、提 PR、踩坑清单见 **[RELEASING.md](RELEASING.md)**（含本机
`git push` 不通时的替代做法）。快速命令：

```powershell
node test/run.mjs                      # 51 项断言，退出码 0 才算过
npm publish --dry-run --access public  # 只列文件，不校验 token
npm publish --access public
npm view dsh-deferred-approvals version dist-tags --json
```

---

# English

> Also available as a standalone file: [README.en.md](README.en.md).

Non-blocking approvals for DeepSeek Harness: when a tool needs your permission, the
request is parked as a pending item (`#A1`, `#A2`, …) **and the model keeps working** in
the same turn. You answer whenever you come back — the pending card sits where the
native approval prompt appears, above the composer — and the approved call can be
retried with a one-shot grant.

## The friction this removes

- One tool call waits for an approval click, so the whole turn sits idle while you are in a meeting or away from the desk.
- The model wants to ask "should I delete this file?", fears freezing the conversation, and guesses instead — a worse outcome than asking.

## After installing

- Anything needing approval returns "parked, not executed" immediately; the model keeps working. You clear the pending list once and it carries on.
- Questions wait at most 20 seconds, then the model continues; the question card stays and can be answered whenever.
- Approvals are session-scoped: another session cannot decide your pending items.

**Expected savings (measured):** in the last 210 `ask_user_question` calls, **91** were explicitly given a longer `timeout` by the model (120 / 180 / 300 / -1), turning the 20-second timed question back into a long block. With this release those calls are denied before execution and told to retry without the parameter; a question returns control after at most 20 seconds. For approvals, one request used to freeze the whole turn until you clicked; now the model keeps working on other subtasks — based on a typical 2–10 minute wait for a human decision, roughly **80%+** of that wall-clock wait can be spent on useful work (how much depends on how fast you come back to approve).

## What changes

- Before: an approval request froze the whole turn until you clicked.
- Now: the request becomes a background to-do. The model continues with other subtasks,
  or picks a route that needs no escalation.
- After you approve: a host event tells the model to retry the original call, and the
  host lets it through under a one-shot grant (no second dialog).

## When it stays out of the way

Approval is a host permission, not conversation content. The plugin only intercepts
approvals the native policy was already going to ask for; with a `never` policy or no
native approval, it does nothing and never raises the session policy on its own
(`forceAskPolicy` defaults to `false`).

## How it works

1. **Intercept** at the outermost `approval/request` waterfall: record tool name,
   argument fingerprint, permission level and justification, immediately return
   `rejected` to that call, and show it as "parked, not executed".
2. **Rewrite the tool result** so the model sees "parked as #A1 — do not wait, do not
   retry blindly; cancel it if you solved it another way".
3. **Continue**: the same assistant turn carries on with other work.
4. **Decide**: allow once (one-shot grant, fingerprint-matched, 5-minute TTL, consumed
   on use), allow every same-class request for this conversation, deny with a note, or
   dismiss.
5. **Deliver**: a host event (`source.kind = 'deferred-approval'`) wakes or steers the
   model; if the session allows interrupting (`interruptOnDecision: true`, or the model
   opted in with `pending(action="interrupt", value="on")` under `model` mode) and no
   tool is running, the in-flight thinking is cancelled first so the decision is visible
   at once. A session that is offline queues the event for its next resume.
6. **Ledger**: every decision is recorded, so `pending` answers definitively ("already
   approved — do not cancel") and late clicks on an expired card are still honoured.
7. **Expiry**: pending items expire after 15 minutes, silently, without waking the model.
8. **Wait tiers** (optional): the model can set a session policy with
   `pending(action="wait", value="2m"|"15m"|"forever"|"continue")` or mark a single call
   with `[wait:2m]` in `justification`. A timed tier holds the call, executes it inline on
   approval, and on timeout returns "timed out, not executed" so the model can choose to
   keep waiting (`[wait:forever]`), do other work, or cancel. `forever` behaves like the
   native blocking flow but still uses the plugin's card and ledger.

## Requirements

- DeepSeek Harness 0.2.1 or newer with a Web profile.
- No runtime dependencies: Host uses `node:crypto` plus `tools` / `approval` / `agents` /
  `systemPrompt` (optionally `connection`, `typertGateway`); the Client uses `slots` /
  `locale` / `uiSession`.

## Install

```sh
dsh plugin --profile web add dsh-deferred-approvals
```

(The npm package is this plugin, prebuilt; install from GitHub with `github:Haoming0311/dsh-deferred-approvals` instead.)

## Notes

- The Host half is loaded at startup; restart DSH after changing its source.
- The Client half appears as an orange badge and a "pending" count in the composer row,
  plus the native-style orange dot on sessions that have a parked approval.

MIT licensed.


## Timed questions (merged from dsh-timed-questions)

The same bundle also switches `ask_user_question` in the standard preset to **timed mode**:

- after asking, the model waits at most `timeout` seconds (default 20); on timeout the tool
  returns `{pending:true, callId}` and the model keeps working;
- the question card stays on screen and can be answered any time; the answer reaches the
  model as a user message (next step while running, a new turn when idle);
- a single call may pass its own `timeout`; `-1` means "wait for an answer";
- this is built-in DSH capability (`mode: timed` on `@deepseek-ai/dsh-tool-ask-user`).

Scope: **new sessions**. Existing sessions keep the preset they started with.

### After a DSH upgrade

`cordis.patch.yml` is a whole-preset override, so it can go stale when DSH ships a new
standard preset. The host half compares the shipped preset with this copy at startup and
regenerates it when it drifts (keeping `mode: timed` and `timeout`), then asks the user to
restart DSH so new sessions pick it up. Manually: `node check-preset-drift.mjs --regenerate`.
