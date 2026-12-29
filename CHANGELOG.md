# 更新记录

## 0.4.9 (2026-12-29)

- 新增 GitHub 仓库引导（不占输入框、不打扰）：
  - 审批弹窗标题栏加轻量 `⭐ Star` 文字链，仅在用户主动打开面板时出现；
  - 累计活跃 15 分钟 + 连续空闲 3 分钟、且无挂起审批/弹窗未打开/页面可见时，右下角最多弹出一次 320px 非模态小卡片（12 秒收起，`localStorage` 记住，终身最多一次）。
- README 增补「目录权限扫描说明」，逐项对应静态扫描标记的写文件 / 读文件 / 网络访问 / 环境变量。
- 补仓库展示资产：`assets/icon.png`、`screenshots.json`、发布用稳定名 tarball，便于插件目录与 dsh-market 展示和更新检查。

## 0.4.8 (2026-12-24)

- 适配 DSH 0.4.0-alpha.1 的 standard 预设变更：重新生成 `cordis.patch.yml` ——
  新增 `progress-updates` 行；移除已不存在的 `delegation` 分组、`workflow-ptc`、`tool-workflow`；
  子代理三行（`tool-subagent-control` / `tool-subagent` / `tool-subagent-fork`）改为顶层；
  保留 `ask_user_question` 的 `mode: timed` / `timeout: 20`。
- 0.4.7 在 DSH 0.4.0-alpha.1 上首次启动时仍会携带旧预设（靠 `timed.js` 启动时自愈，
  需再重启一次 DSH 才生效）；0.4.8 装好即是与官方对齐的副本，不再需要这一轮漂移自愈。

## 0.4.7 (2026-12-17)

- 按 dshopen.org 收录审核建议，撤销会话规则也校验所属会话：
  - `revokeRule(ruleId, sessionId)` 与 `/api/deferred-approvals/revoke` 现在要求 `sessionId`，只允许创建该规则的会话撤销；缺 `sessionId` 返回 `session-required`，别的会话的 ruleId 返回 `not-found` 且规则不受影响。
  - 客户端调用撤销时带上当前 `sessionId`。
  - 回归测试新增缺 sessionId / 错会话 / 所属会话撤销及撤销后同类调用重新挂起的断言。

## 0.4.6 (2026-12-17)

- 修复 dshopen.org 审核指出的一次性授权与并发隔离问题：
  - 待办不再按参数指纹全局合并，也不跨会话共享；每个审批请求各自一条待办，相同参数的并发等待需要分别确认。
  - 一次性授权改为按 **会话 + 指纹** 隔离、按次数排队、每次消费一项的单次队列：「允许一次」只放行对应的一次重试，不再被别的会话或后续同参调用复用。
  - 待办软上限按会话分别计算，一个会话的请求不会挤掉别的会话的待办；审批请求只接受与当前会话匹配的 callInfo。
  - 回归测试新增跨会话同参隔离、一次性授权单次消费、同参并发等待分别确认等断言。

## 0.4.5 (2026-12-17)

- 仓库迁移到新 GitHub：`https://github.com/Haoming0311/dsh-deferred-approvals`。
- 审批挂起通知补上等待档用法：`deferredNotice` 两个分支和系统提示 `POLICY` 都写明「下一步依赖授权结果 → 用 `pending(action="wait", value="2m")` 后重试，或写 `[wait:2m]`」；能并行做别的事则保持默认 `continue`。
- 锁定 `ask_user_question` 等待时长：新增配置 `lockAskTimeout`（默认 `true`）与 `askTimeoutSeconds`（默认 `20`）；模型显式传不等于锁定值的 `timeout`（含 `-1`）会在 `tools/pre-execute` 被拒，问题不会发出，并提示去掉参数后重试。系统提示新增 `timed-questions:policy` 段落。
- 测试更新：`test/run.mjs` 覆盖 waterfall 链、超时锁定（120 / -1 / 10 被拒，缺省与 20 放行）和等待档提示。

## 0.4.1 (2026-11-26)

- 与 0.4.0 内容相同：npm 上残留了一个 staged 的 0.4.0（`E409 Cannot publish over previously staged version`），`npm unpublish` 清不掉，改发 0.4.1。

- 新增**等待档**：模型可以在发起前选“这次我要等结果”，不再一律挂起。
  - 会话级：`pending(action="wait", value="continue" | "2m" | "15m" | "forever")`；单次调用：在 `justification` 里写 `[wait:2m]`（也接受 `90s`、`10m`），优先级单次 > 会话 > 默认 `continue`。
  - 选了等待档后，插件占住这次调用直到用户决定或超时，**在同一次工具调用里**返回真实结果——按时批准就是 1 步，省掉“挂起后再想一步”的完整上下文；`forever` 等价原生阻塞但保留插件卡片与台账。
- 限时等待超时返回“等待超时、未执行”，并给模型三个选项：标 `[wait:forever]` 重试继续等、先做别的（待办保留后台）、`pending cancel` 撤销；不要用同样短档轮询。
- 超时的待办保持 pending，用户之后批准仍走“一次性授权 + 重试通知”；等待中的待办不会被 ttl 或软上限清理掉。
- 标记从审批卡片文案里剥离，且不参与参数指纹（不影响批准后重试匹配）。
- `pending(action="list")` 增加“等待策略（本会话）”一行与“模型正在等 / 上次等待已超时”；面板卡片显示“模型正在等你 · 剩约 N 分钟”。
- 新增配置 `allowWaitIntent`（默认 `true`，总开关）与 `maxWaitMinutes`（默认 `15`，限时档上限；`forever` 不受限）。
- 回归测试扩到 76 项：内联放行不投递宿主事件、超时文案与重试、单次标记覆盖会话策略、`forever`、等待中取消、标记剥离。

## 0.3.8 (2026-11-25)

- README 顶部补中英双语门牌行（英文读者可直达文末英文版与 README.en.md）。
- package.json 版本号与 npm 对齐（0.3.7 已发布，但那次发布的提交没推到 GitHub；0.3.9 为徽章补丁，与之一并补记）。

## 0.3.6 (2026-11-24)

- 新增 `interruptOnDecision: model` 模式，并把它设为**默认值**：用户在我思考期间做审批决定时要不要打断我，由模型自己决定——默认不打断（决定在下一步边界送达），模型需要时用 `pending(action="interrupt", value="on")` 打开、`value="off"` 关回、`value="clear"` 回默认；固定 `true`/`false` 时模型侧调用会被拒绝并说明宿主设置。
- `pending(action="list")` 增加本会话打断策略一行，模型随时能看到自己是 on 还是 off。
- 回归测试补 `interruptOnDecision: model` 一节（默认不打断 / 开启后中断 / 关回 steer / clear / 固定值不可覆盖），并修掉 2026-11-23 起 decide 路由要求 `sessionId` 后遗留的 7 处过期调用；当前 51 项断言全过。

## 0.3.5 (2026-11-24)

- 剩余硬编码中文接入字典：mimo-tts 的两条报错、试听默认文本、动作行标签「播报」；deferred-approvals 的三种权限模式标签与「仅本次调用」后缀。界面语言随宿主 locale 自动切换。

## 0.3.4 (2026-11-24)

- README.md 改为中英双语：英文整段并入默认 README（npm 页面、GitHub 首页、插件目录都能直接读到英文），README.en.md 保留为独立单语文件。

## 0.3.3 (2026-11-24)

- README 增加「你可能正卡在这几件事上 / 装上之后」两节（中英文）。

## 0.3.2 (2026-11-24)

修复：

- /api/deferred-approvals/decide 在缺少 sessionId 时，owned() 判断恒为真，可跨会话批准他人的待办；现在缺 sessionId 直接返回 400 session-required。
- grantFor() 清理授权时可能误删其它会话的 grant。
- 离线队列没有长度上限，长时间离线会无限堆积；现在封顶 50 条。

更早版本的记录见仓库 git 历史。
