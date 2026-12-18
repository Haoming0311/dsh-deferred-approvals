/**
 * dsh-deferred-approvals — 非阻塞审批（Host 半）。
 *
 * 目标：审批不再阻塞模型。工具调用需要用户授权时，本插件在审批瀑布最外层
 * 拦截请求：登记为「待办」、立刻给这次调用一个“未执行”的结算结果，模型
 * 同一个回合继续做别的工作；之后用户在界面上点允许/拒绝，插件再把决定以
 * 用户消息送回模型，批准过的调用重试时自动放行（一次性授权）。
 *
 * 关键机制（均为现有公开 API，不依赖任何 @deepseek-ai/* 包）：
 * - `approval/request` 瀑布监听（prepend），抢在 Web 转发层之前拿到请求；
 * - `tools/pre-execute` 记录 callId → 参数指纹，用于一次性授权与同类判定；
 *   同时跟踪“正在执行的工具”：用户做决定时若模型正在长考（本会话无工具在跑），
 *   中断当前思考、立刻送达通知，避免慢模型长考几分钟后基于“没人批准”误撤销待办
 *   （`interruptOnDecision`，默认开；有工具在跑时不中断，退回下一步边界送达；
 *   设为 `'model'` 时改由模型用 `pending(action="interrupt", value="on|off")` 自己定）；
 * - `pending` 工具与“最近决定”台账：撤销/查询时能明确区分“已批准 / 已拒绝 / 已过期”，
 *   用户在卡片刚消失时补点的决定也会被尊重（迟到放行）；
 * - `tools/post-execute` 改写被挂起调用的结果文案，指令模型继续干活、完成后撤销；
 * - `agent.steer` / `agent.followup` 把用户决定送回模型；
 * - `ctx.connection.fetch.register` 注册 Client 面板用的 /api 路由。
 *
 * 使用前提：会话审批策略为 `ask`（插件会把显式设为 `never` 的根会话改成 ask），
 * 否则审批服务在瀑布之前就直接拒绝，插件收不到请求。
 *
 * 已知限制：待办只存在 Host 内存里；DSH 重启后丢失（审批本来就是一次性的）。
 */

import { createHash, randomUUID } from 'node:crypto'

const API_BASE = '/api/deferred-approvals'

const DEFAULTS = {
  /** 待办审批有效期（分钟），到期自动作废且不唤醒模型。 */
  ttlMinutes: 15,
  /** 「允许一次」后一次性授权的有效分钟数。 */
  grantMinutes: 5,
  /** 没有在线客户端时的待办软上限；有客户端时不设限。 */
  softCapAway: 20,
  /** 是否把显式设为 `never` 的根会话审批策略切回 `ask`。
   *  默认 `false`：原生不需要审批时，本插件也不制造审批。 */
  forceAskPolicy: false,
  /** 没有在线 Web 客户端时是否交回原生审批（阻塞或 ACP 应答）。 */
  requireLiveClient: true,
  /**
   * 是否允许模型在发起调用前选等待档：会话级 `pending(action="wait", value="2m"|"15m"|"forever"|"continue")`，
   * 或单次调用在 `justification` 里写 `[wait:2m]`。默认档是 `continue`（挂起后立即返回，模型继续干活）。
   */
  allowWaitIntent: true,
  /** 限时等待档的上限（分钟）；模型写更长的档会被截到这个值。`forever` 不受此限。 */
  maxWaitMinutes: 15,
  /**
   * 不接管的工具名。默认空：连 `plugin_manager`（装/禁插件）也走挂起——
   * 挂起后模型继续，用户批准后重试一次即可，不会阻塞。留这个配置只为特殊场景。
   */
  excludeTools: [],
  /** 扫描过期/清理内存的间隔。 */
  sweepMs: 20000,
  /**
   * 用户做出决定时，若模型正在思考（本会话没有工具在执行），是否中断当前思考、立即送达通知。
   * 否则决定只能等到当前这步 LLM 流结束后才可见——慢模型长考 1~3 分钟期间会一直
   * 以为“没人批准”，进而误撤销待办。
   *
   * - `true`：总是中断当前思考立即送达。
   * - `false`：从不中断，退回“下一步边界送达”。
   * - `'model'`（默认）：由模型自己决定（`pending(action="interrupt", value="on|off|clear")`）。
   *   默认是不打断，模型认为“这次长考更重要、宁可慢一点看到决定”时就不用管；
   *   认为“想尽快拿到批准”时自己开。
   */
  interruptOnDecision: 'model',
}

export const name = 'deferred-approvals'
export const inject = ['tools', 'approval', 'agents', 'systemPrompt']

/**
 * @param ctx - 插件上下文（Cordis）。
 * @param rawConfig - 该行 `config`（可选，未导出 Config 时不校验）。
 */
export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  const log = (...args) => {
    try {
      ctx.logger?.info?.('[deferred-approvals]', ...args)
    } catch {
      /* 日志失败不影响功能 */
    }
  }
  const warn = (...args) => {
    try {
      ctx.logger?.warn?.('[deferred-approvals]', ...args)
    } catch {
      /* 日志失败不影响功能 */
    }
  }

  const state = {
    items: new Map(), // 待办 id -> item
    callInfo: new Map(), // callId -> 参数快照
    deferredCalls: new Map(), // callId -> 改写文案所需的元数据
    grants: new Map(), // sessionId + 指纹 -> 一次性授权队列 [{ sessionId, fingerprint, expiresAt }]（每项只能用一次，只在本会话内有效）
    rules: new Map(), // ruleId -> 本对话放行规则
    offline: new Map(), // sessionId -> 待送达文本数组
    audit: [], // 最近的决定记录（调试用）
    executing: new Map(), // callId -> { sessionId, at }：正在执行的工具（决定送达前判断能否安全中断）
    interruptChoice: new Map(), // sessionId -> true：模型在 'model' 模式下自行开启的「打断我」意愿
    decided: new Map(), // id -> 最近决定快照（pending cancel/list 与“卡片刚消失时的迟到点击”用）
    waitPolicy: new Map(), // sessionId -> 等待意图（未设置 = continue）
    seq: 0,
  }

  //region ---------------------------------------------------------------- 决策与状态

  function normalizeConfig(config) {
    const merged = { ...DEFAULTS }
    if (config && typeof config === 'object') {
      for (const key of Object.keys(DEFAULTS)) {
        if (config[key] !== undefined) merged[key] = config[key]
      }
    }
    merged.ttlMinutes = positiveNumber(merged.ttlMinutes, DEFAULTS.ttlMinutes)
    merged.grantMinutes = positiveNumber(merged.grantMinutes, DEFAULTS.grantMinutes)
    merged.softCapAway = Math.max(1, Math.floor(positiveNumber(merged.softCapAway, DEFAULTS.softCapAway)))
    merged.sweepMs = Math.max(5000, Math.floor(positiveNumber(merged.sweepMs, DEFAULTS.sweepMs)))
    merged.excludeTools = Array.isArray(merged.excludeTools) ? merged.excludeTools.map(String) : []
    merged.allowWaitIntent = merged.allowWaitIntent !== false
    merged.maxWaitMinutes = Math.min(120, Math.max(1, Math.floor(positiveNumber(merged.maxWaitMinutes, DEFAULTS.maxWaitMinutes))))
    // 'model' / 'auto' 保留为模式串，交给模型侧开关决定；其余按布尔处理（默认 true）。
    const interruptRaw = merged.interruptOnDecision
    merged.interruptOnDecision = interruptRaw === 'model' || interruptRaw === 'auto'
      ? 'model'
      : interruptRaw !== false
    return merged
  }

  function positiveNumber(value, fallback) {
    const n = typeof value === 'number' ? value : Number(value)
    return Number.isFinite(n) && n > 0 ? n : fallback
  }

  function hasLiveClient() {
    try {
      const gateway = ctx.get('typertGateway')
      return typeof gateway?.hasLiveClient === 'function' ? gateway.hasLiveClient() === true : false
    } catch {
      return false
    }
  }

  function audit(kind, item, detail) {
    state.audit.push({ kind, id: item?.id, tool: item?.toolName, detail, at: Date.now() })
    if (state.audit.length > 100) state.audit.splice(0, state.audit.length - 100)
  }

  function itemCount(sessionId) {
    let n = 0
    for (const item of state.items.values()) if (!sessionId || item.sessionId === sessionId) n += 1
    return n
  }

  /** 本会话当前是否有工具在执行（决定送达时：有则不中断，只走下一步边界）。 */
  function hasExecutingTool(sessionId) {
    for (const info of state.executing.values()) {
      if (info.sessionId === sessionId) return true
    }
    return false
  }

  /**
   * 本会话此刻是否允许「用户做决定时打断模型思考」。
   * - 配置为 true/false：宿主意愿，模型侧不可覆盖；
   * - 配置为 'model'：由模型用 pending(action="interrupt") 自己决定，未表态时默认不打断。
   */
  function interruptAllowed(sessionId) {
    if (cfg.interruptOnDecision === 'model') return state.interruptChoice.get(sessionId) === true
    return cfg.interruptOnDecision === true
  }

  //region ---------------------------------------------------------------- 等待档

  /** `[wait:2m]` / `[wait:forever]` / `[wait:continue]`；也接受 90s、1.5m。 */
  const WAIT_MARKER = /\[wait:\s*(continue|forever|\d+(?:\.\d+)?\s*[smh])\s*\]/i

  /** 档位说明（给人看的），如 “最多等 2 分钟”“永久等待直到回复”。 */
  function describeIntent(intent) {
    if (intent?.kind === 'forever') return '永久等待直到用户回复'
    if (intent?.kind === 'minutes') return `最多等 ${intent.label}`
    return '不等待（挂起后立即返回）'
  }

  /**
   * 解析档位值：`continue` / `forever` / `2m` / `90s` / `1h`。
   * 限时档按 `maxWaitMinutes` 截断（`forever` 不截）；无法解析或时长过短返回 `undefined`。
   */
  function parseWaitValue(raw) {
    if (typeof raw !== 'string') return undefined
    const value = raw.trim().toLowerCase()
    if (value === 'continue') return { kind: 'continue' }
    if (value === 'forever') return { kind: 'forever' }
    const match = /^(\d+(?:\.\d+)?)\s*([smh])$/.exec(value)
    if (!match) return undefined
    const amount = Number(match[1])
    if (!Number.isFinite(amount) || amount <= 0) return undefined
    const unit = match[2] === 's' ? 1000 : match[2] === 'h' ? 3600000 : 60000
    const ms = Math.min(amount * unit, cfg.maxWaitMinutes * 60000)
    if (ms < 1000) return undefined
    return { kind: 'minutes', ms, label: formatWaitLabel(ms) }
  }

  /** 毫秒 → 人话（2 分钟 / 15 分钟 / 45 秒）。 */
  function formatWaitLabel(ms) {
    const minutes = ms / 60000
    if (minutes >= 1) return `${Number(minutes.toFixed(minutes >= 10 ? 0 : 1))} 分钟`
    return `${Math.round(ms / 1000)} 秒`
  }

  /** 从 justification 里剥掉 `[wait:…]`，同时返回它声明的意图。 */
  function splitWaitMarker(text) {
    const source = typeof text === 'string' ? text : ''
    if (source === '') return { intent: undefined, text: '' }
    const match = WAIT_MARKER.exec(source)
    if (!match) return { intent: undefined, text: source }
    const intent = parseWaitValue(match[1].replace(/\s+/g, ''))
    if (!intent) return { intent: undefined, text: source }
    const cleaned = source.replace(match[0], '').replace(/\s{2,}/g, ' ').trim()
    return { intent, text: cleaned }
  }

  function sessionWaitIntent(sessionId) {
    return state.waitPolicy.get(sessionId) ?? { kind: 'continue' }
  }

  /**
   * 这次审批该不该等、等多久：单次调用标记 > 会话策略 > 默认不等待。
   * `allowWaitIntent: false` 时一律不等待。
   */
  function resolveWaitIntent(request) {
    if (cfg.allowWaitIntent !== true) return { kind: 'continue' }
    const info = request.callId ? state.callInfo.get(request.callId) : undefined
    if (info?.waitIntent) return info.waitIntent
    return sessionWaitIntent(request.agent.session.id)
  }

  function hasWaiters(item) {
    return Boolean(item?.waiters && item.waiters.size > 0)
  }

  function clearWaitTimer(item) {
    if (item?.waitTimer !== undefined) {
      clearTimeout(item.waitTimer)
      item.waitTimer = undefined
    }
  }

  /** 结算一条待办上所有等待中的调用（用户决定、超时、撤销都走这里）。 */
  function settleItemWait(item, outcome) {
    if (!item) return
    clearWaitTimer(item)
    const waiters = item.waiters ? [...item.waiters] : []
    if (item.waiters) item.waiters.clear()
    item.waitUntil = undefined
    for (const waiter of waiters) {
      try {
        waiter(outcome)
      } catch {
        /* 单个 waiter 失败不影响其它调用 */
      }
    }
  }

  /**
   * 等待档：把这次审批挂住，直到用户决定 / 超时 / 调用被取消。
   * 返回真实审批结果，工具照常执行或显示“未执行”——模型在同一次调用里拿到它，
   * 不再额外投递宿主事件，也就省掉了“挂起后再想一步”的那次完整上下文。
   */
  function holdRequest(request, item, intent) {
    const callId = request.callId
    const meta = callId ? state.deferredCalls.get(callId) : undefined
    if (meta) {
      meta.waiting = true
      meta.waitLabel = intent.kind === 'forever' ? '永久' : intent.label
      meta.waitForever = intent.kind === 'forever'
    }
    if (!item.waiters) item.waiters = new Set()
    // 每次审批请求各自持有一条待办（不再按参数指纹合并），这里记录的是本次调用的等待计时。
    if (item.waitUntil === undefined) {
      item.waitStartedAt = Date.now()
      item.waitTimeout = false
      item.waitUntil = intent.kind === 'forever' ? Infinity : Date.now() + intent.ms
      if (intent.kind === 'minutes') {
        item.waitTimer = setTimeout(() => {
          item.waitTimeout = true
          // 待办保留 pending：用户之后仍可批准，走“迟到放行”让模型重试。
          for (const entry of state.deferredCalls.values()) {
            if (entry.itemId === item.id) entry.timedOut = true
          }
          audit('wait-timeout', item)
          settleItemWait(item, 'rejected')
        }, intent.ms)
      }
    }
    return new Promise((resolve) => {
      let done = false
      const signal = request.signal
      const finish = (outcome) => {
        if (done) return
        done = true
        if (onAbort) signal.removeEventListener('abort', onAbort)
        item.waiters.delete(finish)
        if (outcome === 'cancelled' && callId) {
          const entry = state.deferredCalls.get(callId)
          if (entry) entry.resolved = 'cancelled'
        }
        if (item.waiters.size === 0) {
          clearWaitTimer(item)
          item.waitUntil = undefined
        }
        resolve(outcome)
      }
      const onAbort = signal ? () => finish('cancelled') : undefined
      if (onAbort) signal.addEventListener('abort', onAbort, { once: true })
      item.waiters.add(finish)
      if (signal?.aborted) finish('cancelled')
    })
  }

  //endregion

  function normalizeId(value) {
    return typeof value === 'string' ? value.trim().replace(/^#/, '') : ''
  }

  /** 记一次已处理结果（批准/拒绝/忽略/过期/撤销），供 pending 工具给出确定答复。 */
  function rememberDecision(item, decision, note) {
    if (!item?.id) return
    state.decided.set(item.id, {
      id: item.id,
      sessionId: item.sessionId,
      toolName: item.toolName,
      mode: item.mode,
      fingerprint: item.fingerprint,
      classKey: item.classKey,
      decision,
      note: typeof note === 'string' ? note : '',
      at: Date.now(),
    })
    while (state.decided.size > 200) {
      const oldest = state.decided.keys().next().value
      state.decided.delete(oldest)
    }
  }

  function minutesAgo(at) {
    const minutes = Math.max(0, Math.round((Date.now() - at) / 60000))
    return minutes < 1 ? '刚刚' : `约 ${minutes} 分钟前`
  }

  function decidedLabel(entry) {
    switch (entry.decision) {
      case 'once':
        return '用户已批准'
      case 'session':
        return '已随同类放行'
      case 'deny':
        return '用户已拒绝'
      case 'dismiss':
        return '用户已忽略'
      case 'expired':
        return '已过期作废'
      case 'cancelled':
        return '已被撤销'
      default:
        return entry.decision
    }
  }

  function removeItem(item) {
    if (!item) return
    state.items.delete(item.id)
  }

  function expireOldest(sessionId) {
    let oldest = undefined
    for (const item of state.items.values()) {
      if (item.status !== 'pending') continue
      if (sessionId && item.sessionId !== sessionId) continue
      // 模型正在等的待办不能被新请求挤掉：它背后有一次真实的工具调用占着。
      if (hasWaiters(item)) continue
      if (oldest === undefined || item.createdAt < oldest.createdAt) oldest = item
    }
    if (oldest !== undefined) {
      removeItem(oldest)
      audit('superseded', oldest, 'cap')
    }
  }

  function createPending(agent, request) {
    const sessionId = agent.session.id
    const rawInfo = state.callInfo.get(request.callId)
    const info = rawInfo && rawInfo.sessionId === sessionId ? rawInfo : undefined
    const fingerprint = info?.fingerprint ?? `call:${request.callId ?? randomUUID()}`
    const classKey = info?.classKey ?? `${request.toolName}|`

    const cap = hasLiveClient() ? Infinity : cfg.softCapAway
    // 待办与容量都按会话隔离：一个会话的请求不能复用、合并或挤掉别的会话的待办。
    while (itemCount(sessionId) >= cap) expireOldest(sessionId)

    const now = Date.now()
    const id = `A${++state.seq}`
    const item = {
      id,
      sessionId,
      toolName: request.toolName,
      callId: request.callId,
      reason: typeof request.reason === 'string' ? request.reason.slice(0, 500) : '',
      displayReason: request.displayReason,
      summary: info?.summary ?? '',
      mode: info?.mode ?? '',
      justification: info?.justification ?? '',
      fingerprint,
      classKey,
      status: 'pending',
      createdAt: now,
      expiresAt: now + cfg.ttlMinutes * 60000,
    }
    state.items.set(id, item)
    return { item, duplicate: false }
  }

  function ruleFor(sessionId, classKey) {
    for (const rule of state.rules.values()) {
      if (rule.sessionId === sessionId && rule.classKey === classKey) return rule
    }
    return undefined
  }

  function grantKey(sessionId, fingerprint) {
    return `${sessionId}\u0000${fingerprint}`
  }

  function setOnceGrant(sessionId, fingerprint, now) {
    const key = grantKey(sessionId, fingerprint)
    const queue = (state.grants.get(key) ?? []).filter((grant) => grant.expiresAt > now)
    queue.push({
      sessionId,
      fingerprint,
      expiresAt: now + cfg.grantMinutes * 60000,
    })
    state.grants.set(key, queue)
  }

  function clearOnceGrant(sessionId, fingerprint) {
    state.grants.delete(grantKey(sessionId, fingerprint))
  }

  function grantFor(sessionId, fingerprint) {
    const key = grantKey(sessionId, fingerprint)
    const queue = state.grants.get(key)
    if (!queue || queue.length === 0) return undefined
    const now = Date.now()
    while (queue.length > 0 && queue[0].expiresAt <= now) queue.shift()
    if (queue.length === 0) {
      state.grants.delete(key)
      return undefined
    }
    return queue[0]
  }

  /** 一次性授权只能消费一次：只对应一次获批后的重试，不会放行之后相同参数的其它调用。 */
  function consumeOnceGrant(sessionId, fingerprint) {
    const key = grantKey(sessionId, fingerprint)
    const queue = state.grants.get(key)
    if (!queue || queue.length === 0) return
    const now = Date.now()
    while (queue.length > 0 && queue[0].expiresAt <= now) queue.shift()
    if (queue.length > 0) queue.shift()
    if (queue.length === 0) state.grants.delete(key)
  }

  function snapshot(sessionId) {
    const items = []
    for (const item of state.items.values()) {
      if (item.status !== 'pending') continue
      if (sessionId && item.sessionId !== sessionId) continue
      items.push({
        id: item.id,
        sessionId: item.sessionId,
        toolName: item.toolName,
        reason: item.reason,
        displayReason: item.displayReason,
        summary: item.summary,
        mode: item.mode,
        justification: item.justification,
        createdAt: item.createdAt,
        expiresAt: item.expiresAt,
        waiting: hasWaiters(item),
        waitUntil: item.waitUntil ?? null,
        waitTimeout: item.waitTimeout === true,
      })
    }
    items.sort((a, b) => a.createdAt - b.createdAt)
    const rules = []
    for (const rule of state.rules.values()) {
      if (sessionId && rule.sessionId !== sessionId) continue
      rules.push({
        id: rule.id,
        toolName: rule.toolName,
        mode: rule.mode,
        createdAt: rule.createdAt,
        uses: rule.uses,
      })
    }
    rules.sort((a, b) => a.createdAt - b.createdAt)
    // 最近已处理：让界面也能显示“你刚点的决定被如何处置”（与 pending 工具的台账同源）。
    const decided = []
    const cutoff = Date.now() - cfg.ttlMinutes * 60000
    for (const entry of state.decided.values()) {
      if (sessionId && entry.sessionId !== sessionId) continue
      if (entry.at < cutoff) continue
      decided.push({
        id: entry.id,
        sessionId: entry.sessionId,
        toolName: entry.toolName,
        mode: entry.mode,
        decision: entry.decision,
        at: entry.at,
      })
    }
    decided.sort((a, b) => b.at - a.at)
    if (decided.length > 10) decided.length = 10
    return {
      serverNow: Date.now(),
      ttlMinutes: cfg.ttlMinutes,
      grantMinutes: cfg.grantMinutes,
      items,
      rules,
      decided,
    }
  }

  //endregion

  //region ---------------------------------------------------------------- 送信给模型

  /**
   * 构造一条“宿主事件”消息。source.kind 刻意不是 `user`：这样 Chat 会把它渲染成
   * 上下文通知（inject），而不是用户气泡——审批决定来自宿主与用户点击，不是对话内容。
   */
  function makeUserMessage(text) {
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'deferred-approval' },
    }
    return deepFreeze(message)
  }

  function deepFreeze(value) {
    if (value === null || typeof value !== 'object') return value
    for (const key of Object.keys(value)) deepFreeze(value[key])
    return Object.freeze(value)
  }

  function pushOffline(sessionId, text) {
    const list = state.offline.get(sessionId) ?? []
    list.push(text)
    // 2026-11-23 修：offline 只增不减，模型长时间离线时会一直涨。每个会话保留最近 50 条。
    while (list.length > 50) list.shift()
    state.offline.set(sessionId, list)
  }

  function deliver(sessionId, text) {
    if (!text) return 'skipped'
    let agent
    try {
      agent = ctx.agents.get(sessionId)
    } catch {
      agent = undefined
    }
    if (agent === undefined) {
      pushOffline(sessionId, text)
      return 'offline'
    }
    try {
      if (agent.status === 'idle') {
        agent.followup(makeUserMessage(text))
        return 'followup'
      }
      // 模型在跑：决定一做出就该尽快可见。若本会话没有工具在执行（正在长考），
      // 且本会话允许打断（宿主要么直接开启，要么在 'model' 模式下由模型自己开），
      // 中断当前思考再投递；否则退回到下一步边界送达，避免杀掉运行中的工具。
      if (interruptAllowed(sessionId) && !hasExecutingTool(sessionId)) {
        try {
          agent.cancel({ kind: 'hook', reason: 'deferred-approvals: user decision' }, { keepInbox: true })
          log('interrupted running agent to deliver decision', sessionId)
          agent.followup(
            makeUserMessage(
              text + '\n（宿主已中断你刚才进行中的思考以及时送达本通知；被截断的思考已保留在历史里，属正常现象。）',
            ),
          )
          return 'interrupted'
        } catch (error) {
          warn('interrupt failed, falling back to steer', error?.message ?? error)
        }
      }
      try {
        agent.steer(makeUserMessage(text))
      } catch {
        agent.followup(makeUserMessage(text))
      }
      return 'steered'
    } catch (error) {
      warn('deliver failed', error?.message ?? error)
      pushOffline(sessionId, text)
      return 'offline'
    }
  }

  function flushOffline(sessionId) {
    const list = state.offline.get(sessionId)
    if (!list || list.length === 0) return
    state.offline.delete(sessionId)
    for (const text of list) deliver(sessionId, text)
  }

  //endregion

  //region ---------------------------------------------------------------- 审批拦截

  ctx.on(
    'approval/request',
    async function deferredApproval(request, next) {
      try {
        if (!shouldDefer(request)) {
          warn(
            'approval delegated to native (blocking):',
            request?.toolName ?? '?',
            '| callId=' + String(request?.callId ?? '-'),
            '| reason=' + delegationReason(request),
          )
          return next()
        }
        const sessionId = request.agent.session.id
        const rawInfo = state.callInfo.get(request.callId)
        const info = rawInfo && rawInfo.sessionId === sessionId ? rawInfo : undefined

        if (info) {
          const grant = grantFor(sessionId, info.fingerprint)
          if (grant) {
            consumeOnceGrant(sessionId, info.fingerprint)
            audit('auto-grant-once', { id: 'grant', toolName: request.toolName }, info.fingerprint)
            return 'allowed-once'
          }
          const rule = ruleFor(sessionId, info.classKey)
          if (rule) {
            rule.uses += 1
            audit('auto-grant-session', { id: rule.id, toolName: request.toolName }, info.classKey)
            return 'allowed-once'
          }
        }

        const intent = resolveWaitIntent(request)
        const created = createPending(request.agent, request)
        state.deferredCalls.set(request.callId, {
          at: Date.now(),
          itemId: created.item.id,
          duplicate: created.duplicate,
          toolName: request.toolName,
          mode: info?.mode ?? '',
        })
        audit('deferred', created.item, created.duplicate ? 'duplicate' : undefined)
        if (intent.kind === 'continue') return 'rejected'
        audit('deferred-wait', created.item, describeIntent(intent))
        return await holdRequest(request, created.item, intent)
      } catch (error) {
        warn('approval intercept failed', error?.message ?? error)
        return next()
      }
    },
    { prepend: true },
  )

  function shouldDefer(request) {
    if (!request || !request.agent) return false
    if (!request.callId) return false
    // 注意：这里不能拿 forceAskPolicy 当开关。forceAskPolicy 只决定“是否改会话策略”，
    // 而“要不要接管这次审批”取决于原生是否真的发生了审批（能走到这里就是发生了）。
    if (cfg.excludeTools.includes(request.toolName)) return false
    if (cfg.requireLiveClient && !hasLiveClient()) return false
    return true
  }

  /** 记录“为什么把这次审批交回原生阻塞路径”，方便排查漏挂起。 */
  function delegationReason(request) {
    if (!request || !request.agent) return 'no-agent'
    if (!request.callId) return 'no-callId'
    if (cfg.excludeTools.includes(request.toolName)) return 'excluded-tool'
    if (cfg.requireLiveClient && !hasLiveClient()) return 'no-live-client'
    return 'unknown'
  }

  //endregion

  //region ---------------------------------------------------------------- 参数快照 / 结果改写

  ctx.on('tools/pre-execute', function captureCall(exec, next) {
    try {
      if (exec && exec.callId && exec.agent) {
        const args = exec.arguments
        const mode = args && typeof args === 'object' && typeof args.sandbox_permissions === 'string' ? args.sandbox_permissions : ''
        const rawJustification =
          args && typeof args === 'object' && typeof args.justification === 'string' ? args.justification : ''
        // `[wait:…]` 是模型给这次调用的等待意图；从展示文案里剥掉，别让用户在卡片上看到协议字。
        const { intent: waitIntent, text: justification } = splitWaitMarker(rawJustification)
        state.callInfo.set(exec.callId, {
          at: Date.now(),
          name: exec.name,
          sessionId: exec.agent.session.id,
          fingerprint: fingerprintOf(exec.name, args),
          classKey: `${exec.name}|${mode}`,
          mode,
          justification,
          waitIntent,
          summary: summarize(exec.name, args),
        })
        state.executing.set(exec.callId, { sessionId: exec.agent.session.id, at: Date.now() })
      }
    } catch (error) {
      warn('capture call failed', error?.message ?? error)
    }
    return next()
  })

  ctx.on('tools/post-execute', async function rewriteDeferredResult(exec, result, next) {
    const callId = exec?.callId
    if (callId) state.executing.delete(callId)
    const decision = await next()
    /* 稳定性修复（2026-11-06 审计 P1）：exec 可能为空/无 callId（上方用可选链即为此），
       此处曾裸解引用 exec.callId，post-execute 钩子会抛异常 */
    const meta = callId ? state.deferredCalls.get(callId) : undefined
    if (!meta) return decision
    state.deferredCalls.delete(callId)
    if (decision.kind !== 'accept') return decision
    const item = state.items.get(meta.itemId)
    let text
    if (meta.timedOut) text = timeoutNotice(item, meta, exec)
    else if (meta.resolved === 'deny') text = deniedNotice(item, meta, exec)
    else if (meta.resolved === 'dismiss') text = dismissedNotice(item, meta, exec)
    else if (meta.resolved === 'cancelled') text = cancelledNotice(item, meta, exec)
    else text = deferredNotice(item, meta, exec)
    return { kind: 'block', feedback: [{ type: 'text', text }] }
  })

  /** 等待档的提示文案共用这段工具标签（item 可能已随拒绝被移除，退回 meta / exec）。 */
  function waitToolLabel(item, meta, exec) {
    const toolName = item?.toolName ?? meta?.toolName ?? exec?.name ?? '工具'
    const mode = item?.mode ?? meta?.mode
    return `${toolName}${mode ? ` · ${mode}` : ''}`
  }

  /** 限时等待没等到人：让模型自己选“继续等到永远 / 先做别的 / 放弃”。 */
  function timeoutNotice(item, meta, exec) {
    const id = item?.id ?? meta?.itemId ?? '?'
    const label = meta?.waitLabel ?? '一段时间'
    return [
      `[审批等待超时] #${id} ${waitToolLabel(item, meta, exec)} 等了 ${label}，用户仍未回复，本次未执行。`,
      '选择：① 继续等到用户回复 —— 用相同参数重试，并在 justification 里写 [wait:forever]；',
      '② 先做别的 —— 待办仍在后台，用户批准后你会收到通知；',
      `③ 放弃 —— pending(action="cancel", id="${id}", reason="...")。`,
      '不要用同样的短档反复重试（那等于轮询）。',
    ].join('\n')
  }

  function deniedNotice(item, meta, exec) {
    const id = item?.id ?? meta?.itemId ?? '?'
    return `[审批被拒绝] #${id} ${waitToolLabel(item, meta, exec)}：用户在等待期间拒绝了这次操作，未执行。换方式或调整方案；如仍需要，重新发起会再次请求授权。`
  }

  function dismissedNotice(item, meta, exec) {
    const id = item?.id ?? meta?.itemId ?? '?'
    return `[审批被忽略] #${id} ${waitToolLabel(item, meta, exec)}：用户关掉了这次请求（未批准也未拒绝），本次未执行。如仍需要，重新发起会生成新待办。`
  }

  function cancelledNotice(item, meta, exec) {
    const id = item?.id ?? meta?.itemId ?? '?'
    return `[审批取消] #${id} ${waitToolLabel(item, meta, exec)}：这次调用被取消，未执行。`
  }

  function deferredNotice(item, meta, exec) {
    const id = item?.id ?? '?'
    const toolName = item?.toolName ?? exec.name
    const mode = item?.mode ? ` · ${item.mode}` : ''
    if (meta.duplicate) {
      return `[审批已挂起] #${id} ${toolName}${mode} 仍在等待用户，本次未执行。不要重复重试同一调用；继续做别的工作，或结束本回合等待宿主事件。若这一步卡住主流程、不批准就无法继续，可用相同参数重试并在 justification 写 [wait:2m]（或先 pending(action="wait", value="2m") 再重试），让这次调用等用户决定。`
    }
    return [
      `[审批已挂起] #${id} ${toolName}${mode} 未执行，用户可在后台审批。`,
      '默认不要等待也不要反复重试：先做其它工作；若这是唯一要做的事，直接结束本回合等待宿主事件（用户批准后你会被立即唤醒，届时用相同参数重试即可自动放行）。',
      `如果这一步是关键路径、拿不到结果就没法继续：先 pending(action="wait", value="2m") 再重试同一调用（或对支持 justification 的工具写 [wait:2m] / [wait:forever]），让这次调用占住等用户决定；等待超时会返回「审批等待超时」，不会重复弹新待办。`,
      `只有已用其它方式完成/明确不再需要时，才调用 pending(action="cancel", id="${id}", reason="...") 撤销；不要因为等待过久而撤销。`,
    ].join('\n')
  }

  function fingerprintOf(toolName, args) {
    /* 安全修复（2026-11-06 审计 P1）：数组参数曾折叠成 {}，不同数组参数共享同一指纹，
       会把一次授权放大到所有同工具数组调用；保留数组内容参与哈希 */
    const copy = args && typeof args === 'object' ? (Array.isArray(args) ? [...args] : { ...args }) : {}
    // 只比较“会产生同样效果”的参数：说明文字、理由、超时都不改变授权对象本身。
    delete copy.justification
    delete copy.description
    delete copy.timeoutMs
    return `${toolName}:${createHash('sha256').update(stableStringify(copy)).digest('hex').slice(0, 32)}`
  }

  function stableStringify(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined'
    if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(',')}]`
    const keys = Object.keys(value).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }

  function summarize(toolName, args) {
    if (!args || typeof args !== 'object') return ''
    if (typeof args.command === 'string') return args.command
    if (typeof args.path === 'string') return args.path
    if (typeof args.file_path === 'string') return args.file_path
    if (typeof args.url === 'string') return args.url
    try {
      return stableStringify(args)
    } catch {
      return ''
    }
  }

  function truncate(text, max) {
    const value = typeof text === 'string' ? text : String(text ?? '')
    return value.length > max ? `${value.slice(0, max)}…` : value
  }

  //endregion

  //region ---------------------------------------------------------------- 用户决定

  /**
   * 等待档下用户已决定：直接结算正在等的那次调用，不额外投递宿主事件。
   * 放行时删掉改写元数据，让 post-execute 不再把成功结果改成“挂起”。
   */
  function settleWaiting(item, outcome, decision, noteText) {
    rememberDecision(item, decision, noteText)
    removeItem(item)
    for (const [callId, meta] of [...state.deferredCalls]) {
      if (meta.itemId !== item.id) continue
      if (outcome === 'allowed-once') state.deferredCalls.delete(callId)
      else meta.resolved = decision
    }
    settleItemWait(item, outcome)
    return { ok: true, inline: true }
  }

  /** 模型正占着回合等这条待办时的决定分支。 */
  function decideWaiting(item, decision, noteText, now) {
    if (decision === 'session') {
      const { rule, others } = grantSessionRule(item, now)
      const parked = []
      for (const other of others) {
        if (hasWaiters(other)) settleWaiting(other, 'allowed-once', 'session', noteText)
        else {
          rememberDecision(other, 'session', noteText)
          removeItem(other)
          parked.push(other)
        }
      }
      settleWaiting(item, 'allowed-once', 'session', noteText)
      audit('allowed-session-wait', item, rule.id)
      if (parked.length > 0) deliver(item.sessionId, approveSessionNotice(item, rule, parked))
      return { ok: true, ruleId: rule.id, inline: true }
    }
    const outcome = decision === 'once' ? 'allowed-once' : 'rejected'
    settleWaiting(item, outcome, decision, noteText)
    audit(decision === 'once' ? 'allowed-once-wait' : `${decision}-wait`, item, noteText)
    return { ok: true, inline: true }
  }

  function decideItem(id, decision, note, sessionId) {
    const key = normalizeId(id)
    const noteText = typeof note === 'string' ? note.trim().slice(0, 500) : ''
    const now = Date.now()
    // 待办、决定与迟到决定都按会话隔离；缺 sessionId 一律不匹配，不能跨会话批准/拒绝。
    const owned = (entry) => Boolean(sessionId) && entry.sessionId === sessionId
    const item = state.items.get(key)

    if (item && item.status === 'pending' && !owned(item)) return { ok: false, error: 'not-found' }
    if (!item || item.status !== 'pending') {
      // 迟到的决定：待办刚被模型撤销/过期，但用户在还没刷新掉的卡片上点了按钮——尊重用户点击。
      const remembered = state.decided.get(key)
      if (!remembered || !owned(remembered) || now - remembered.at > cfg.grantMinutes * 60000) {
        return { ok: false, error: 'not-found' }
      }
      return decideRemembered(remembered, decision, noteText, now)
    }

    // 等待档：模型正占着这次调用等结果——直接结算，不额外投递宿主事件。
    if (hasWaiters(item)) return decideWaiting(item, decision, noteText, now)

    if (decision === 'dismiss') {
      rememberDecision(item, 'dismiss', noteText)
      removeItem(item)
      audit('dismissed', item)
      return { ok: true }
    }
    if (decision === 'deny') {
      rememberDecision(item, 'deny', noteText)
      removeItem(item)
      audit('denied', item)
      deliver(item.sessionId, denyNotice(item, noteText))
      return { ok: true }
    }
    if (decision === 'once') {
      setOnceGrant(item.sessionId, item.fingerprint, now)
      rememberDecision(item, 'once', noteText)
      removeItem(item)
      audit('allowed-once', item)
      deliver(item.sessionId, approveOnceNotice(item, noteText))
      return { ok: true }
    }
    if (decision === 'session') {
      const { rule, others } = grantSessionRule(item, now)
      rememberDecision(item, 'session', noteText)
      removeItem(item)
      for (const other of others) {
        rememberDecision(other, 'session', noteText)
        removeItem(other)
      }
      const batch = [item, ...others]
      audit('allowed-session', item, rule.id)
      deliver(item.sessionId, approveSessionNotice(item, rule, batch))
      return { ok: true, ruleId: rule.id }
    }
    return { ok: false, error: 'bad-decision' }
  }

  function grantSessionRule(primary, now) {
    const rule = {
      id: `R${++state.seq}`,
      sessionId: primary.sessionId,
      toolName: primary.toolName,
      mode: primary.mode,
      classKey: primary.classKey,
      createdAt: now,
      uses: 0,
    }
    state.rules.set(rule.id, rule)
    const others = []
    for (const other of [...state.items.values()]) {
      if (
        other.id !== primary.id &&
        other.status === 'pending' &&
        other.sessionId === primary.sessionId &&
        other.classKey === primary.classKey
      ) {
        others.push(other)
      }
    }
    return { rule, others }
  }

  /** 待办已不在 pending 时（刚被撤销/过期/已处理）的迟到决定：仍然尊重用户这次点击。 */
  function decideRemembered(entry, decision, note, now) {
    const prior = entry.decision
    // 双击/重复提交同一决定：幂等返回，不重复授权、不重复打扰模型。
    if (prior === decision) return { ok: true, late: true, unchanged: true }
    if (decision === 'dismiss') {
      entry.decision = 'dismiss'
      entry.note = note
      entry.at = now
      audit('dismissed-late', entry)
      return { ok: true, late: true }
    }
    if (decision === 'deny') {
      // 用户最新意图优先：撤掉此前留下的放行。
      clearOnceGrant(entry.sessionId, entry.fingerprint)
      for (const rule of [...state.rules.values()]) {
        if (rule.sessionId === entry.sessionId && rule.classKey === entry.classKey) state.rules.delete(rule.id)
      }
      entry.decision = 'deny'
      entry.note = note
      entry.at = now
      audit('denied-late', entry, note)
      deliver(entry.sessionId, denyNotice(entry, note))
      return { ok: true, late: true }
    }
    if (decision === 'once') {
      setOnceGrant(entry.sessionId, entry.fingerprint, now)
      entry.decision = 'once'
      entry.note = note
      entry.at = now
      audit('allowed-once-late', entry)
      deliver(entry.sessionId, lateApproveNotice(entry, prior))
      return { ok: true, late: true }
    }
    if (decision === 'session') {
      const { rule, others } = grantSessionRule(entry, now)
      for (const other of others) {
        rememberDecision(other, 'session', note)
        removeItem(other)
      }
      entry.decision = 'session'
      entry.note = note
      entry.at = now
      audit('allowed-session-late', entry, rule.id)
      deliver(entry.sessionId, approveSessionNotice(entry, rule, [entry, ...others]))
      return { ok: true, ruleId: rule.id, late: true }
    }
    return { ok: false, error: 'bad-decision' }
  }

  function lateApproveNotice(entry, prior) {
    const mode = entry.mode ? ` · ${entry.mode}` : ''
    const context =
      prior === 'cancelled'
        ? '——虽然该待办刚被你撤销'
        : prior === 'expired'
          ? '——虽然该待办已过期'
          : ''
    return `[宿主事件] 用户批准了 #${entry.id}（${entry.toolName}${mode}）${context}；一次性授权已记录（${cfg.grantMinutes} 分钟内有效）。若原操作仍需执行，用相同参数重试即可自动放行；已完成则不要重做。`
  }

  function revokeRule(ruleId, sessionId) {
    const rule = state.rules.get(typeof ruleId === 'string' ? ruleId : '')
    if (!rule) return { ok: false, error: 'not-found' }
    // 会话规则属于创建它的会话；别的会话不能按猜测的 ruleId 撤销。
    if (typeof sessionId !== 'string' || sessionId === '' || rule.sessionId !== sessionId) {
      return { ok: false, error: 'not-found' }
    }
    state.rules.delete(rule.id)
    audit('rule-revoked', { id: rule.id, toolName: rule.toolName })
    return { ok: true }
  }

  function approveOnceNotice(item, note) {
    const mode = item.mode ? ` · ${item.mode}` : ''
    return `[宿主事件] 用户已批准 #${item.id}（${item.toolName}${mode}，一次性授权${note ? `；备注：${note}` : ''}）。先核对是否仍需要：需要就用相同参数重试（宿主自动放行），已完成则不要重做。`
  }

  function approveSessionNotice(item, rule, batch) {
    const mode = rule.mode ? ` · ${rule.mode}` : ''
    const ids = batch.map((entry) => `#${entry.id}`).join('、')
    return `[宿主事件] 用户已放行本对话的同类操作（${rule.toolName}${mode}），并批准 ${ids}。需要就重试（宿主自动放行），已完成/不需要的不要重做。`
  }

  function denyNotice(item, note) {
    const mode = item.mode ? ` · ${item.mode}` : ''
    return `[宿主事件] 用户拒绝了 #${item.id}（${item.toolName}${mode}）${note ? `：${note}` : ''}。该操作未执行，请换方式或调整方案。`
  }

  //endregion

  //region ---------------------------------------------------------------- 模型侧工具

  const pendingTool = {
    name: 'pending',
    description:
      '查看/撤销挂起的审批待办（挂起=未执行、不阻塞）、设置本会话的审批等待策略，以及决定「用户在我思考期间做审批决定时，要不要打断我的思考」。list 会一并列出最近已批准/拒绝/撤销的待办；已用其它方式完成或不再需要时，调用 action="cancel" 撤销对应待办（id 见结果里的 #A1）。若该待办刚被用户决定，cancel 会直接告诉你结果而不是误撤。action="wait" 设置本会话的等待策略：value=continue（默认：挂起后立即返回、你继续干活）、2m / 15m（这次调用占住最多等这么久，期间回合停住）、forever（一直等到用户回复）；也可以只给单次调用用：在 justification 里写 [wait:2m]。限时等待超时后会返回“等待超时、未执行”，由你再选继续等（标 [wait:forever]）/ 先做别的 / 放弃。action="interrupt" 只在宿主把 interruptOnDecision 配成 model 时有效：value=on 允许用户决定打断你的长考（决定立刻可见，代价是当前思考被掐断）、value=off 不打断（决定在下一步边界送达，思考完整保留，也是默认）、value=clear 清掉你的选择回到默认。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'cancel', 'interrupt', 'wait'],
          description:
            'list 查看当前会话的待办、最近决定、已放行规则与等待策略；cancel 按 id 撤销一个待办；wait 设置本会话等待策略（用 value=continue/2m/15m/forever）；interrupt 设置「用户决定是否允许打断我思考」（需宿主配置为 model）。',
        },
        id: {
          type: 'string',
          description: 'cancel 时必填：待办编号，例如 "A1"（带不带 # 均可）。',
        },
        reason: {
          type: 'string',
          description: '撤销原因（一句话，便于事后审计）。',
        },
        value: {
          type: 'string',
          enum: ['on', 'off', 'clear', 'continue', '2m', '15m', 'forever'],
          description: 'wait 时必填：continue 不等待（默认）、2m / 15m 限时等待、forever 永久等待。interrupt 时必填：on 允许打断我的思考、off 不打断、clear 回到默认。',
        },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: typeof value === 'string' ? value : String(value ?? '') }]
      },
    },
    isConcurrencySafe() {
      return true
    },
    async execute(args, exec) {
      const sessionId = exec?.agent?.session?.id
      if (!sessionId) return '当前调用没有会话，无法管理待办。'
      if (args.action === 'list') return listPendingText(sessionId)
      if (args.action === 'interrupt') return setInterruptChoice(sessionId, args.value)
      if (args.action === 'wait') return setWaitPolicy(sessionId, args.value)
      if (args.action === 'cancel') {
        const id = normalizeId(args.id)
        const item = state.items.get(id)
        if (item && item.status === 'pending' && item.sessionId === sessionId) {
          const reason = typeof args.reason === 'string' ? args.reason.slice(0, 200) : undefined
          rememberDecision(item, 'cancelled', reason)
          removeItem(item)
          audit('cancelled-by-model', item, reason)
          if (hasWaiters(item)) {
            for (const [callId, meta] of [...state.deferredCalls]) {
              if (meta.itemId === item.id) meta.resolved = 'cancelled'
            }
            settleItemWait(item, 'rejected')
          }
          return `已撤销待办 #${item.id}（${item.toolName}）。用户不会再看到这条请求。`
        }
        const decided = state.decided.get(id)
        if (decided && decided.sessionId === sessionId && Date.now() - decided.at <= cfg.ttlMinutes * 60000) {
          return decidedNotice(decided)
        }
        return `没有找到待办 ${id || '(空 id)'}；可能已过期。用 action="list" 可查看最近处理记录。`
      }
      return '未知 action；支持 list / cancel / interrupt / wait。'
    },
  }

  /**
   * 模型侧开关：用户做审批决定时是否允许打断本会话的思考（仅在宿主配置为 'model' 时生效）。
   * 状态只存 Host 内存，随会话/进程结束消失，与待办一样不做持久化。
   */
  function setInterruptChoice(sessionId, value) {
    const choice = typeof value === 'string' ? value.trim().toLowerCase() : ''
    if (cfg.interruptOnDecision !== 'model') {
      const host = cfg.interruptOnDecision === true ? '开启（总会打断）' : '关闭（从不打断）'
      return `宿主把 interruptOnDecision 配成了固定值：${host}，模型侧无法覆盖；要改成由你决定，需要把 profile 里 deferred-approvals 的 config 设为 interruptOnDecision: model。`
    }
    if (choice === 'clear') {
      state.interruptChoice.delete(sessionId)
      return '已清除你的选择，回到默认：用户做决定时不打断你的思考（决定在下一步边界送达）。'
    }
    if (choice !== 'on' && choice !== 'off') {
      return 'value 需要是 on / off / clear。'
    }
    if (choice === 'on') {
      state.interruptChoice.set(sessionId, true)
      return '已开启：用户在你思考期间做审批决定时，宿主会中断当前思考立即送达（被截断的思考保留在历史里）。适合你正等这个批准、宁可被打断也别空转的时候。'
    }
    state.interruptChoice.delete(sessionId)
    return '已关闭：用户做决定时不会打断你的思考，决定会在下一步边界送达。'
  }

  /**
   * 模型侧等待策略（会话级）。只存内存：重启回到默认 `continue`。
   * 单次调用仍可用 justification 里的 `[wait:…]` 覆盖它。
   */
  function setWaitPolicy(sessionId, value) {
    if (cfg.allowWaitIntent !== true) {
      return '宿主关闭了等待档（allowWaitIntent: false）：审批一律挂起并立即返回“未执行”。'
    }
    const intent = parseWaitValue(value)
    if (!intent) return 'value 需要是 continue / 2m / 15m / forever（也可以写 90s、10m，上限由宿主配置）。'
    if (intent.kind === 'continue') state.waitPolicy.delete(sessionId)
    else state.waitPolicy.set(sessionId, intent)
    const next = describeIntent(intent)
    return [
      `本会话审批等待策略已设为：${next}。`,
      intent.kind === 'continue'
        ? '之后的审批会挂起并立即返回“未执行”，你继续干活；用户在后台批准后你会收到通知。'
        : '之后的审批会占住这次调用等待用户（回合停住）。' + (intent.kind === 'minutes' ? '超时会返回“等待超时、未执行”，你可以标 [wait:forever] 继续等、先做别的，或撤销。' : ''),
      '只影响本会话；需要单次覆盖时在 justification 里写 [wait:continue] / [wait:2m] / [wait:forever]。',
    ].join('\n')
  }

  /** 对一个已处理待办的确定答复——避免模型把“已被批准”误读成“可以撤销”。 */
  function decidedNotice(entry) {
    const ago = minutesAgo(entry.at)
    const mode = entry.mode ? ` · ${entry.mode}` : ''
    switch (entry.decision) {
      case 'once': {
        const grantLive = Date.now() - entry.at <= cfg.grantMinutes * 60000
        return grantLive
          ? `待办 #${entry.id}（${entry.toolName}${mode}）${ago}已被用户批准（一次性授权，${cfg.grantMinutes} 分钟内有效）。不要撤销——若原操作仍需执行，直接用相同参数重试即可自动放行；已完成就不用重做。`
          : `待办 #${entry.id}（${entry.toolName}${mode}）${ago}已被用户批准过，但一次性授权已过期（${cfg.grantMinutes} 分钟）。若原操作仍需执行，重新调用会再次挂起等待用户批准；已完成就不用重做。`
      }
      case 'session':
        return `待办 #${entry.id}（${entry.toolName}${mode}）${ago}已随「本对话允许同类」批准。同类调用重试会自动放行，无需撤销。`
      case 'deny':
        return `待办 #${entry.id}（${entry.toolName}${mode}）${ago}已被用户拒绝${entry.note ? `：${entry.note}` : ''}。无需撤销，请换方式或调整方案。`
      case 'dismiss':
        return `待办 #${entry.id}（${entry.toolName}${mode}）${ago}已被用户忽略关闭（未批准也未拒绝）。如仍需要，重新发起调用会生成新待办。`
      case 'expired':
        return `待办 #${entry.id}（${entry.toolName}${mode}）${ago}已过期自动作废。如仍需要，重新发起调用即可。`
      case 'cancelled':
        return `待办 #${entry.id}（${entry.toolName}${mode}）${ago}已被你撤销${entry.note ? `（原因：${entry.note}）` : ''}。如仍需要，重新发起调用即可。`
      default:
        return `待办 #${entry.id} 已处理（${decidedLabel(entry)}，${ago}）。`
    }
  }

  function listPendingText(sessionId) {
    const items = []
    for (const item of state.items.values()) {
      if (item.status === 'pending' && item.sessionId === sessionId) items.push(item)
    }
    items.sort((a, b) => a.createdAt - b.createdAt)
    const rules = []
    for (const rule of state.rules.values()) if (rule.sessionId === sessionId) rules.push(rule)
    const lines = []
    lines.push(`等待策略（本会话）：${describeIntent(sessionWaitIntent(sessionId))}。`)
    if (items.length === 0) lines.push('当前没有挂起的审批待办。')
    else {
      lines.push(`当前有 ${items.length} 项挂起的审批待办：`)
      for (const item of items) {
        const remaining = Math.max(0, Math.round((item.expiresAt - Date.now()) / 60000))
        const wait = hasWaiters(item)
          ? ` · **模型正在等**（${item.waitUntil === Infinity ? '不超时' : `剩约 ${Math.max(1, Math.ceil((item.waitUntil - Date.now()) / 60000))} 分钟`}）`
          : item.waitTimeout
            ? ' · 上次等待已超时，仍在等你批准'
            : ''
        lines.push(`#${item.id} · ${item.toolName}${item.mode ? `（${item.mode}）` : ''} · 剩余约 ${remaining} 分钟${wait}`)
        if (item.summary) lines.push(`  操作：${truncate(item.summary, 200)}`)
        if (item.reason) lines.push(`  理由：${truncate(item.reason, 200)}`)
      }
    }
    if (rules.length > 0) {
      lines.push(`本对话已放行 ${rules.length} 类操作：`)
      for (const rule of rules) {
        lines.push(`- ${rule.toolName}${rule.mode ? ` · ${rule.mode}` : ''}（已自动放行 ${rule.uses} 次）`)
      }
    }
    const now = Date.now()
    const decided = []
    for (const entry of state.decided.values()) {
      if (entry.sessionId === sessionId && now - entry.at <= cfg.ttlMinutes * 60000) decided.push(entry)
    }
    decided.sort((a, b) => b.at - a.at)
    if (decided.length > 0) {
      lines.push('最近已处理的待办（用于核对，避免误撤）：')
      for (const entry of decided.slice(0, 5)) {
        lines.push(
          `#${entry.id} · ${entry.toolName}${entry.mode ? `（${entry.mode}）` : ''} · ${decidedLabel(entry)} · ${minutesAgo(entry.at)}`,
        )
      }
    }
    if (cfg.interruptOnDecision === 'model') {
      lines.push(
        state.interruptChoice.get(sessionId) === true
          ? '打断策略（本会话）：用户做决定时**会**打断我的思考立即送达（我设的 on）。'
          : '打断策略（本会话）：用户做决定时**不会**打断我的思考（默认 / off）；需要时 pending(action="interrupt", value="on")。',
      )
    }
    return lines.join('\n')
  }

  ctx.effect(() => ctx.tools.register(pendingTool), 'deferred-approvals: pending tool')

  //endregion

  //region ---------------------------------------------------------------- 系统提示

  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: 'deferred-approvals:policy',
        order: 950,
        text: [
          '## 审批挂起（非阻塞）',
          '需要用户授权的调用默认挂起为待办（#A1）并立即返回“未执行”，不会阻塞；你继续做别的工作，用户批准后你会收到通知。',
          '**等待档**：你可以在发起前选择“这次我要等结果”——会话级 `pending(action="wait", value="2m"|"15m"|"forever"|"continue")`，或单次调用在 justification 里写 `[wait:2m]` / `[wait:15m]` / `[wait:forever]` / `[wait:continue]`（优先级：单次 > 会话 > 默认 continue）。选了等待档，宿主会占住这次调用直到用户回复或超时，你会在同一次调用里直接拿到结果（批准则执行，拒绝/忽略/超时则显示未执行）。**判断标准**：下一步依赖这次授权结果、没有它做不下去 → 必须用等待档（最常用 `pending(action="wait", value="2m")` 后重试，或对支持 justification 的工具写 `[wait:2m]`）；能并行做别的 → 保持默认 continue。',
          '限时等待超时后会返回“等待超时、未执行”：继续等就重试并标 `[wait:forever]`，先做别的就放着（待办仍在后台），不要用同样的短档反复重试。',
          '- 不要因为等待过久而撤销待办；只有已用其它方式完成/明确不再需要时，才调用 pending(action="cancel", id="A1", reason="...")。',
          cfg.interruptOnDecision === 'model'
            ? '- 打断策略由你定：默认用户做决定时**不**打断你的思考（决定在下一步边界送达）。若你正在空等这个批准、宁可被打断也不想继续猜，调用 pending(action="interrupt", value="on")；之后想恢复不打断就 value="off"。'
            : '- 若你的思考被宿主中断、紧接着收到批准/拒绝事件，属正常：决定一做出就会即时送达，被截断的思考已保留在历史里。',
          '- 收到批准/拒绝的宿主事件后先核对是否仍需；已完成就不要重做。批准只来自用户，不要自称已获批准。',
        ].join('\n'),
      }),
    'deferred-approvals: policy section',
  )

  //endregion

  //region ---------------------------------------------------------------- 会话策略 / 待办送达

  function applyPolicy(agent) {
    if (!cfg.forceAskPolicy || !agent) return
    try {
      const override = ctx.approval.overrideOf(agent.session)
      if (override === 'never') ctx.approval.setPolicy(agent, 'ask')
    } catch (error) {
      warn('apply approval policy failed', error?.message ?? error)
    }
  }

  ctx.on('agent/created', (payload) => {
    try {
      const agent = payload?.agent
      if (!agent) return
      const roots = ctx.agents.roots()
      if (!roots.includes(agent)) return
      applyPolicy(agent)
      flushOffline(agent.session.id)
    } catch (error) {
      warn('agent/created handling failed', error?.message ?? error)
    }
  })

  try {
    for (const agent of ctx.agents.roots()) applyPolicy(agent)
  } catch (error) {
    warn('initial policy pass failed', error?.message ?? error)
  }

  //endregion

  //region ---------------------------------------------------------------- 过期清理

  ctx.effect(() => {
    const timer = setInterval(() => {
      try {
        const now = Date.now()
        for (const item of [...state.items.values()]) {
          if (item.status === 'pending' && item.expiresAt <= now && !hasWaiters(item)) {
            rememberDecision(item, 'expired', '')
            removeItem(item)
            audit('expired', item)
          }
        }
        for (const [key, queue] of [...state.grants]) {
          const alive = queue.filter((grant) => grant.expiresAt > now)
          if (alive.length === 0) state.grants.delete(key)
          else if (alive.length !== queue.length) state.grants.set(key, alive)
        }
        for (const [callId, info] of [...state.callInfo]) {
          if (now - info.at > 3600000) state.callInfo.delete(callId)
        }
        for (const [callId, meta] of [...state.deferredCalls]) {
          if (now - meta.at > 3600000) state.deferredCalls.delete(callId)
        }
        for (const [id, entry] of [...state.decided]) {
          if (now - entry.at > cfg.ttlMinutes * 60000) state.decided.delete(id)
        }
        // 泄漏兜底：post-execute 理应配对出现；6 小时未归还的条目按泄漏清理（宁可不中断，也不误杀长工具）。
        for (const [callId, info] of [...state.executing]) {
          if (now - info.at > 21600000) state.executing.delete(callId)
        }
      } catch (error) {
        warn('sweep failed', error?.message ?? error)
      }
    }, cfg.sweepMs)
    return () => clearInterval(timer)
  }, 'deferred-approvals: sweep')

  //endregion

  //region ---------------------------------------------------------------- Client HTTP 接口

  ctx.inject(['connection'], (connectionCtx) => {
    const fetcher = connectionCtx.connection?.fetch
    if (!fetcher || typeof fetcher.register !== 'function') {
      warn('connection.fetch unavailable; client panel will not load data')
      return
    }
    const routes = [
      {
        path: `${API_BASE}/state`,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => {
          const sessionId = new URL(request.url).searchParams.get('sessionId') ?? ''
          return jsonResponse(200, { ok: true, ...snapshot(sessionId) })
        },
      },
      {
        path: `${API_BASE}/decide`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const body = await readJson(request)
          if (!body || typeof body.id !== 'string') return jsonResponse(400, { ok: false, error: 'bad-request' })
          // 2026-11-23 修：原来 sessionId 缺省时 decideItem 里的 owned() 恒真，
          // 任何调用方都能批准别的会话的待办。客户端一直有传，这里改成必填。
          if (typeof body.sessionId !== 'string' || body.sessionId === '') {
            return jsonResponse(400, { ok: false, error: 'session-required' })
          }
          const decision = String(body.decision ?? '')
          if (!['once', 'session', 'deny', 'dismiss'].includes(decision)) {
            return jsonResponse(400, { ok: false, error: 'bad-decision' })
          }
          return jsonResponse(200, decideItem(body.id, decision, body.note, body.sessionId))
        },
      },
      {
        path: `${API_BASE}/revoke`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const body = await readJson(request)
          if (!body || typeof body.ruleId !== 'string') return jsonResponse(400, { ok: false, error: 'bad-request' })
          if (typeof body.sessionId !== 'string' || body.sessionId === '') {
            return jsonResponse(400, { ok: false, error: 'session-required' })
          }
          return jsonResponse(200, revokeRule(body.ruleId, body.sessionId))
        },
      },
    ]
    for (const route of routes) {
      connectionCtx.effect(() => fetcher.register(route), `deferred-approvals: ${route.path}`)
    }
  })

  async function readJson(request) {
    try {
      return await request.json()
    } catch {
      return undefined
    }
  }

  function jsonResponse(status, value) {
    return new Response(JSON.stringify(value), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  }

  //endregion
}
