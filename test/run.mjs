/**
 * dsh-deferred-approvals Host 半回归测试（零依赖，Node >= 18）。
 *
 * 运行：node test/run.mjs   （在插件目录下；退出码 0 = 全过）
 *
 * 覆盖：挂起改写、决定送达三分支（中断 / steer / followup）、一次性授权与指纹、
 * 决定台账（pending cancel 的确定答复）、撤销/过期后的迟到决定、双击幂等、
 * 会话归属校验、同类规则批量批准与自动放行、/state 暴露 decided、
 * 等待档（单次标记 / 会话策略 / 内联放行 / 超时 / 取消）。
 */
import { apply } from '../index.js'

const handlers = new Map()
const disposers = []
const routes = []
const agents = new Map()
let tool

function on(event, fn, opts) {
  if (!handlers.has(event)) handlers.set(event, [])
  handlers.get(event).push({ fn, opts })
}

const ctx = {
  logger: { info() {}, warn() {} },
  on,
  effect(fn) {
    const d = fn()
    disposers.push(d)
    return d
  },
  get() {
    return undefined
  },
  tools: {
    register(t) {
      tool = t
    },
  },
  systemPrompt: {
    section() {
      return {}
    },
  },
  agents: {
    roots() {
      return []
    },
    get(id) {
      return agents.get(id)
    },
  },
  inject(_deps, fn) {
    fn({
      connection: {
        fetch: {
          register(r) {
            routes.push(r)
          },
        },
      },
      effect(f) {
        return f()
      },
    })
  },
}

apply(ctx, { requireLiveClient: false, interruptOnDecision: true })

function fire(event, ...args) {
  const list = handlers.get(event) ?? []
  if (list.length === 0) throw new Error(`no handler for ${event}`)
  return list[0].fn(...args)
}
// tools/pre-execute 是 waterfall：按注册顺序链式跑完全部监听器（captureCall 之后还有提问超时锁定）。
const pre = (exec) => {
  const list = handlers.get('tools/pre-execute') ?? []
  const run = (index) => {
    const entry = list[index]
    if (!entry) return { kind: 'allow' }
    return entry.fn(exec, () => run(index + 1))
  }
  return run(0)
}
const post = (exec) => fire('tools/post-execute', exec, { kind: 'accept' }, async () => ({ kind: 'accept' }))
const approval = (req) => fire('approval/request', req, () => 'native')

async function attempt(callId, args, { open = false } = {}) {
  const agent = agents.get('s1')
  pre({ callId, agent, name: 'pwsh', arguments: args })
  const outcome = await approval({ agent, callId, toolName: 'pwsh', reason: 'r', displayReason: 'd' })
  if (!open) await post({ callId, agent, name: 'pwsh' })
  return outcome
}

const decideRoute = routes.find((r) => r.path === '/api/deferred-approvals/decide')
const stateRoute = routes.find((r) => r.path === '/api/deferred-approvals/state')

async function decide(id, decision, note, sessionId) {
  const body = { id, decision }
  if (note !== undefined) body.note = note
  if (sessionId !== undefined) body.sessionId = sessionId
  const res = await decideRoute.fetch(
    new Request('http://localhost/decide', { method: 'POST', body: JSON.stringify(body) }),
  )
  return res.json()
}

async function stateSnapshot() {
  const res = await stateRoute.fetch(new Request('http://localhost/state'))
  return res.json()
}

let failures = 0
function assert(cond, msg) {
  if (cond) console.log('ok  -', msg)
  else {
    failures += 1
    console.error('FAIL-', msg)
  }
}

const agent = {
  session: { id: 's1' },
  status: 'running',
  rec: { cancel: [], steer: [], followup: [] },
  cancel(...a) {
    this.rec.cancel.push(a)
  },
  steer(...a) {
    this.rec.steer.push(a)
  },
  followup(...a) {
    this.rec.followup.push(a)
  },
}
agents.set('s1', agent)

const ARGS = { command: 'Write-Host hi', sandbox_permissions: 'danger-full-access', justification: 'j' }
const ARGS2 = { command: 'other cmd', sandbox_permissions: 'danger-full-access', justification: 'j' }

// 1) 挂起
assert((await attempt('c1', ARGS, { open: true })) === 'rejected', 'approval deferred -> rejected')
const rewritten = await post({ callId: 'c1', agent, name: 'pwsh' })
assert(rewritten.kind === 'block' && rewritten.feedback[0].text.includes('审批已挂起'), 'result rewritten to 挂起 notice')
assert(rewritten.feedback[0].text.includes('不要因为等待过久而撤销'), 'notice tells model not to cancel while waiting')
assert(rewritten.feedback[0].text.includes('pending(action="wait"'), 'notice tells model the wait option for critical-path calls')

// 2) 决定送达：running + 无工具执行 -> 中断思考
const d1 = await decide('A1', 'once', undefined, 's1')
assert(d1.ok === true, 'decide once ok')
assert(agent.rec.cancel.length === 1, 'running model was interrupted (cancel called once)')
assert(agent.rec.cancel[0][1]?.keepInbox === true, 'interrupt keeps inbox')
assert(agent.rec.followup.length >= 1, 'notice delivered via followup after interrupt')
const notice1 = agent.rec.followup.at(-1)[0].content[0].text
assert(notice1.includes('用户已批准 #A1'), 'approval notice text delivered')
assert(notice1.includes('宿主已中断'), 'interruption explained to model')

// 2b) 双击幂等：同一决定重复提交不重复授权、不重复打扰模型
const followupsBeforeDup = agent.rec.followup.length
const dup = await decide('A1', 'once', undefined, 's1')
assert(dup.ok === true && dup.unchanged === true, 'repeat decide is idempotent (ok + unchanged)')
assert(agent.rec.followup.length === followupsBeforeDup, 'no duplicate notice on repeat decide')

// 3) 相同参数重试（仅 justification 不同）自动放行
assert((await attempt('c2', { ...ARGS, justification: 'other' })) === 'allowed-once', 'grant consumed on retry (justification ignored)')

// 4) pending cancel 对已批准待办给出确定答复
const cancelOut = await tool.execute({ action: 'cancel', id: '#A1' }, { agent: { session: { id: 's1' } } })
assert(cancelOut.includes('已被用户批准') && cancelOut.includes('不要撤销'), 'cancel on approved item says 已批准/不要撤销: ' + cancelOut.slice(0, 40))

// 5) 有工具在执行 -> 不中断，退回 steer；且错误会话归属被拒
await attempt('c3', ARGS2, { open: true })
const wrongSession = await decide('A2', 'deny', 'nope', 'other-session')
assert(wrongSession.ok === false && wrongSession.error === 'not-found', 'decide with wrong sessionId rejected')
assert(agent.rec.steer.length === 0 && agent.rec.cancel.length === 1, 'rejected cross-session decide has no side effects')
const d2 = await decide('A2', 'deny', 'nope', 's1')
assert(d2.ok === true, 'decide deny with correct sessionId ok')
assert(agent.rec.cancel.length === 1, 'no interrupt while a tool is executing')
assert(agent.rec.steer.length === 1, 'steered instead of interrupted')
await post({ callId: 'c3', agent, name: 'pwsh' })

// 6) 迟到放行：模型撤销后用户仍点了批准
await attempt('c4', ARGS2)
const cancelA3 = await tool.execute({ action: 'cancel', id: 'A3' }, { agent: { session: { id: 's1' } } })
assert(cancelA3.includes('已撤销待办 #A3'), 'model cancelled A3')
const d3 = await decide('A3', 'once', undefined, 's1')
assert(d3.ok === true && d3.late === true, 'late approve on cancelled item honored')
const lateNotice = agent.rec.followup.at(-1)[0].content[0].text
assert(lateNotice.includes('刚被你撤销') && lateNotice.includes('自动放行'), 'late approval notice explains context')
assert((await attempt('c5', ARGS2)) === 'allowed-once', 'late grant works on retry')

// 7) 迟到拒绝会撤销此前的放行
const d4 = await decide('A3', 'deny', 'changed mind', 's1')
assert(d4.ok === true && d4.late === true, 'late deny honored')
assert((await attempt('c6', ARGS2)) === 'rejected', 'late deny revoked the grant -> re-pended (A4)')

// 8) idle 模型：直接 followup，不中断
agent.status = 'idle'
const cancelBeforeIdle = agent.rec.cancel.length
const d5 = await decide('A4', 'deny', undefined, 's1')
assert(d5.ok === true, 'decide on idle agent ok')
assert(agent.rec.cancel.length === cancelBeforeIdle, 'no interrupt for idle agent')
assert(agent.rec.followup.length >= 2, 'idle delivery via followup')

// 9) list 展示最近决定
const listOut = await tool.execute({ action: 'list' }, { agent: { session: { id: 's1' } } })
assert(listOut.includes('最近已处理的待办'), 'list shows recent decisions')
assert(listOut.includes('用户已批准'), 'list shows 已批准 entry')

// 9b) /state 暴露 decided（供面板显示“最近已处理”）
const snap = await stateSnapshot()
assert(Array.isArray(snap.decided) && snap.decided.length > 0, '/state exposes decided array')
const a1Decided = snap.decided.find((e) => e.id === 'A1')
assert(a1Decided && a1Decided.decision === 'once' && a1Decided.sessionId === 's1', '/state decided entry for A1 carries decision + sessionId')

// 10) 本对话允许同类：批量批准 + 后续同类自动放行
agent.status = 'running'
assert((await attempt('c7', ARGS)) === 'rejected', 'c7 pended as A5')
assert((await attempt('c8', { ...ARGS, command: 'another' })) === 'rejected', 'c8 pended as A6')
const d6 = await decide('A5', 'session', undefined, 's1')
assert(d6.ok === true && d6.ruleId, 'session rule created')
const afterSession = await tool.execute({ action: 'list' }, { agent: { session: { id: 's1' } } })
assert(/#A6[^\n]*已随同类放行/.test(afterSession), 'A6 batch-approved and recorded as decided')
assert(!/#A6[^\n]*剩余/.test(afterSession), 'A6 no longer pending')
assert((await attempt('c9', { ...ARGS, command: 'rule pass' })) === 'allowed-once', 'same-class call auto-passed by rule')

// 11) 未知 id
const d7 = await decide('A99', 'once', undefined, 's1')
assert(d7.ok === false && d7.error === 'not-found', 'unknown id -> not-found')

// 11b) 等待档：单次调用标 [wait:…]，用户及时批准 -> 同一次调用里直接执行，不投递宿主事件
const execS1 = { agent: { session: { id: 's1' } } }
// 用 workspace-write（不同于测试 10 已放行的 danger-full-access 同类），避免被会话规则自动放行。
const WARGS = { command: 'w', sandbox_permissions: 'workspace-write', justification: 'j' }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function findWaiting() {
  for (let i = 0; i < 100; i += 1) {
    const snap = await stateSnapshot()
    const item = snap.items.find((entry) => entry.waiting && entry.sessionId === 's1')
    if (item) return item
    await sleep(10)
  }
  throw new Error('no waiting item appeared')
}
function startAttempt(callId, args, signal) {
  const agent = agents.get('s1')
  pre({ callId, agent, name: 'pwsh', arguments: args })
  return approval({ agent, callId, toolName: 'pwsh', reason: 'r', displayReason: 'd', signal })
}

const deliveredBeforeWait = agent.rec.followup.length + agent.rec.steer.length
const waitingP = startAttempt('w1', { ...WARGS, command: 'wait-once', justification: 'j [wait:1s]' })
const waitingA = await findWaiting()
assert(waitingA.justification === 'j', 'wait marker is stripped from the displayed justification')
const dw = await decide(waitingA.id, 'once', undefined, 's1')
assert(dw.ok === true && dw.inline === true, 'wait mode: approve resolves the held call inline')
assert((await waitingP) === 'allowed-once', 'wait mode: held call gets allowed-once')
const postWait = await post({ callId: 'w1', agent, name: 'pwsh' })
assert(postWait.kind === 'accept', 'wait mode: approved call is not rewritten to 挂起')
assert(agent.rec.followup.length + agent.rec.steer.length === deliveredBeforeWait, 'wait mode: no host event for inline approval')

// 11c) 限时等待超时 -> 未执行 + 超时文案；待办保留，用户之后批准仍可重试
const waitingP2 = startAttempt('w2', { ...WARGS, command: 'wait-timeout', justification: 'j [wait:1s]' })
const waitingB = await findWaiting()
assert(waitingB.waitUntil !== null, 'wait mode: finite deadline exposed to the client')
assert((await waitingP2) === 'rejected', 'wait mode: timeout rejects the held call')
const postTimeout = await post({ callId: 'w2', agent, name: 'pwsh' })
assert(postTimeout.kind === 'block' && postTimeout.feedback[0].text.includes('审批等待超时'), 'timeout result tells the model it timed out')
assert(postTimeout.feedback[0].text.includes('[wait:forever]'), 'timeout result tells the model how to keep waiting')
const listTimeout = await tool.execute({ action: 'list' }, execS1)
assert(listTimeout.includes('上次等待已超时'), 'timed-out item stays pending and is marked in list')
const lateOk = await decide(waitingB.id, 'once', undefined, 's1')
assert(lateOk.ok === true, 'approve after timeout is honored')
assert(agent.rec.steer.length + agent.rec.followup.length > deliveredBeforeWait, 'approve after timeout delivers a host event (retry path)')
assert((await attempt('w3', { ...WARGS, command: 'wait-timeout' })) === 'allowed-once', 'retry after late approval is auto-granted')

// 11d) 会话级策略：forever；模型在等时用户批准 -> 内联放行、无宿主事件
const policyOut = await tool.execute({ action: 'wait', value: 'forever' }, execS1)
assert(policyOut.includes('永久等待'), 'session wait policy set to forever')
assert((await tool.execute({ action: 'list' }, execS1)).includes('等待策略（本会话）：永久等待'), 'list shows session wait policy')
const deliveredBeforeForever = agent.rec.followup.length + agent.rec.steer.length
const waitingP3 = startAttempt('w4', { ...WARGS, command: 'wait-forever' })
const waitingC = await findWaiting()
assert(waitingC.waitUntil === null, 'forever wait has no deadline')
const dForever = await decide(waitingC.id, 'once', undefined, 's1')
assert(dForever.ok === true, 'approve while holding (forever) ok')
assert((await waitingP3) === 'allowed-once', 'forever wait resolves allowed-once')
assert(agent.rec.followup.length + agent.rec.steer.length === deliveredBeforeForever, 'forever inline approval sends no host event')

// 11e) 单次标记可以覆盖会话策略；策略可改回 continue
const outOverride = await attempt('w5', { ...WARGS, command: 'wait-continue', justification: 'j [wait:continue]' })
assert(outOverride === 'rejected', 'per-call [wait:continue] overrides session forever')
await post({ callId: 'w5', agent, name: 'pwsh' })
const resetOut = await tool.execute({ action: 'wait', value: 'continue' }, execS1)
assert(resetOut.includes('不等待'), 'session wait policy reset to continue')
assert((await attempt('w6', { ...WARGS, command: 'wait-default' })) === 'rejected', 'default policy keeps parking immediately')
await post({ callId: 'w6', agent, name: 'pwsh' })

// 11f) 等待中调用被取消 -> cancelled，不投递、不留计时器
const abortController = new AbortController()
const waitingP4 = startAttempt('w7', { ...WARGS, command: 'wait-abort', justification: 'j [wait:1s]' }, abortController.signal)
const waitingD = await findWaiting()
abortController.abort()
assert((await waitingP4) === 'cancelled', 'aborting the held call settles it as cancelled')
const postAbort = await post({ callId: 'w7', agent, name: 'pwsh' })
assert(postAbort.feedback[0].text.includes('审批取消'), 'aborted call result explains cancellation')
const afterAbort = await stateSnapshot()
assert(!afterAbort.items.some((entry) => entry.waiting), 'aborted wait no longer shows as waiting')

// 11g) 按会话隔离：相同参数、不同会话各自一条待办；一次批准不跨会话生效
const SEC_ARGS = { command: 'security-scope-1', sandbox_permissions: 'workspace-write', justification: 'j' }
const rec3 = { cancel: [], steer: [], followup: [] }
const agent3 = {
  session: { id: 's3' },
  status: 'idle',
  cancel(...a) { rec3.cancel.push(a) },
  steer(...a) { rec3.steer.push(a) },
  followup(...a) { rec3.followup.push(a) },
}
agents.set('s3', agent3)
async function pendIn(agentObj, callId, args) {
  pre({ callId, agent: agentObj, name: 'pwsh', arguments: args })
  const outcome = await approval({ agent: agentObj, callId, toolName: 'pwsh', reason: 'r', displayReason: 'd' })
  await post({ callId, agent: agentObj, name: 'pwsh' })
  return outcome
}
assert((await attempt('sec-s1-a', SEC_ARGS)) === 'rejected', 'security: s1 request pended')
assert((await pendIn(agent3, 'sec-s3-a', SEC_ARGS)) === 'rejected', 'security: s3 same-params request pended separately')
const snapSec = await stateSnapshot()
const s1SecItem = snapSec.items.find((entry) => entry.sessionId === 's1' && entry.summary.includes('security-scope-1'))
const s3SecItem = snapSec.items.find((entry) => entry.sessionId === 's3' && entry.summary.includes('security-scope-1'))
assert(Boolean(s1SecItem && s3SecItem) && s1SecItem.id !== s3SecItem.id, 'security: same-params pending items are separate per session')
const crossSecDecide = await decide(s1SecItem.id, 'once', undefined, 's3')
assert(crossSecDecide.ok === false && crossSecDecide.error === 'not-found', 'security: another session cannot approve this pending item')
const secS1Decide = await decide(s1SecItem.id, 'once', undefined, 's1')
assert(secS1Decide.ok === true, 'security: owner session approves its own pending item')
assert((await pendIn(agent3, 'sec-s3-r1', SEC_ARGS)) === 'rejected', 'security: s1 one-shot grant does not auto-allow s3 same-params call')
assert((await attempt('sec-s1-r1', { ...SEC_ARGS, justification: 'changed' })) === 'allowed-once', 'security: approved s1 retry consumes its one-shot grant')
assert((await attempt('sec-s1-r2', SEC_ARGS)) === 'rejected', 'security: second s1 same-params call is not auto-allowed')

// 11h) 相同参数并发等待：各自一条待办，一次允许只放行对应的那一次调用
const CONC_ARGS = { command: 'security-concurrent-wait', sandbox_permissions: 'workspace-write', justification: 'j [wait:forever]' }
const concP1 = startAttempt('conc-w1', CONC_ARGS)
const concP2 = startAttempt('conc-w2', CONC_ARGS)
let concItems = []
for (let i = 0; i < 100; i += 1) {
  const snap = await stateSnapshot()
  concItems = snap.items.filter((entry) => entry.sessionId === 's1' && entry.waiting && entry.summary.includes('security-concurrent-wait'))
  if (concItems.length >= 2) break
  await sleep(10)
}
assert(concItems.length === 2 && concItems[0].id !== concItems[1].id, 'security: concurrent same-params waits each get their own pending item')
const concFirst = concItems[0]
const concSecond = concItems[1]
const concDec1 = await decide(concFirst.id, 'once', undefined, 's1')
assert(concDec1.ok === true && concDec1.inline === true, 'security: approve once resolves its waiting item inline')
assert((await concP1) === 'allowed-once', 'security: only the corresponding held call gets allowed-once')
const secondBefore = await Promise.race([
  concP2.then((v) => `resolved:${v}`),
  sleep(80).then(() => 'pending'),
])
assert(secondBefore === 'pending', 'security: identical-params concurrent wait stays pending after the first decision')
const snapMid = await stateSnapshot()
assert(snapMid.items.some((entry) => entry.id === concSecond.id && entry.waiting), 'security: the second waiting item is still waiting')
const concDec2 = await decide(concSecond.id, 'once', undefined, 's1')
assert(concDec2.ok === true, 'security: the second pending item requires and accepts its own confirmation')
assert((await concP2) === 'allowed-once', 'security: the second held call resolves only after its own confirmation')
await post({ callId: 'conc-w1', agent, name: 'pwsh' })
await post({ callId: 'conc-w2', agent, name: 'pwsh' })

// 11i) 撤销会话规则也按会话归属校验：缺 sessionId / 别的会话都不能撤销
const revokeRoute = routes.find((r) => r.path === '/api/deferred-approvals/revoke')
async function revokeRuleReq(ruleId, sessionId) {
  const body = { ruleId }
  if (sessionId !== undefined) body.sessionId = sessionId
  const res = await revokeRoute.fetch(new Request('http://localhost/revoke', { method: 'POST', body: JSON.stringify(body) }))
  return res.json()
}
const ruleSnap = await stateSnapshot()
const sessionRule = ruleSnap.rules.find((entry) => entry.toolName === 'pwsh' && entry.mode === 'danger-full-access')
assert(Boolean(sessionRule), 'security: session rule exists before revoke checks')
const noSessionRevoke = await revokeRuleReq(sessionRule.id)
assert(noSessionRevoke.ok === false && noSessionRevoke.error === 'session-required', 'security: revoke rule without sessionId rejected')
const wrongSessionRevoke = await revokeRuleReq(sessionRule.id, 's3')
assert(wrongSessionRevoke.ok === false && wrongSessionRevoke.error === 'not-found', 'security: another session cannot revoke this session rule')
assert((await stateSnapshot()).rules.some((entry) => entry.id === sessionRule.id), 'security: failed revoke leaves the rule untouched')
const ownSessionRevoke = await revokeRuleReq(sessionRule.id, 's1')
assert(ownSessionRevoke.ok === true, 'security: owner session can revoke its rule')
assert((await stateSnapshot()).rules.every((entry) => entry.id !== sessionRule.id), 'security: revoked rule is gone')
assert((await attempt('rv-after', { ...ARGS2, command: 'after-rule-revoked' })) === 'rejected', 'security: same-class call pends again after rule revoke')
await post({ callId: 'rv-after', agent, name: 'pwsh' })

// 12) 默认配置 = interruptOnDecision: 'model' —— 是否在模型思考时打断，交给模型自己决定
const routes2 = []
const tools2 = []
const agents2 = new Map()
const handlers2 = new Map()
const on2 = (event, fn) => {
  if (!handlers2.has(event)) handlers2.set(event, [])
  handlers2.get(event).push({ fn })
}
const ctx2 = {
  ...ctx,
  on: on2,
  tools: {
    register(t) {
      tools2.push(t)
    },
  },
  agents: {
    roots() {
      return []
    },
    get(id) {
      return agents2.get(id)
    },
  },
  inject(_deps, fn) {
    fn({
      connection: {
        fetch: {
          register(r) {
            routes2.push(r)
          },
        },
      },
      effect(f) {
        return f()
      },
    })
  },
}
// 不传 interruptOnDecision：走 DEFAULTS（'model'），下面第一条断言即验证默认值
apply(ctx2, { requireLiveClient: false })
const tool2 = tools2[0]
const agent2 = {
  session: { id: 's2' },
  status: 'running',
  rec: { cancel: [], steer: [], followup: [] },
  cancel(...a) {
    this.rec.cancel.push(a)
  },
  steer(...a) {
    this.rec.steer.push(a)
  },
  followup(...a) {
    this.rec.followup.push(a)
  },
}
agents2.set('s2', agent2)
const fire2 = (event, ...args) => handlers2.get(event)[0].fn(...args)
const decide2 = async (id, decision, sessionId = 's2') => {
  const route = routes2.find((r) => r.path === '/api/deferred-approvals/decide')
  const res = await route.fetch(
    new Request('http://localhost/decide', {
      method: 'POST',
      body: JSON.stringify({ id, decision, sessionId }),
    }),
  )
  return res.json()
}
const exec2 = { agent: { session: { id: 's2' } } }
const pend2 = async (callId, command) => {
  const agent = agent2
  fire2('tools/pre-execute', { callId, agent, name: 'pwsh', arguments: { ...ARGS, command } }, () => undefined)
  const outcome = await fire2('approval/request', { agent, callId, toolName: 'pwsh', reason: 'r', displayReason: 'd' }, () => 'native')
  // 同 attempt(open:false)：清掉 executing 记录，否则“有工具在执行”会压过打断策略。
  fire2('tools/post-execute', { callId, agent, name: 'pwsh' }, { kind: 'accept' }, async () => ({ kind: 'accept' }))
  return outcome
}

assert((await pend2('m1', 'model cmd 1')) === 'rejected', 'model mode: first approval pended')
const m1 = await decide2('A1', 'deny')
assert(m1.ok === true, 'model mode: decide ok')
assert(agent2.rec.cancel.length === 0 && agent2.rec.steer.length === 1, 'model mode default: no interrupt, decision steered')

const onOut = await tool2.execute({ action: 'interrupt', value: 'on' }, exec2)
assert(onOut.includes('已开启'), 'model mode: model can opt in to interrupting')
assert((await pend2('m2', 'model cmd 2')) === 'rejected', 'model mode: second approval pended')
const m2 = await decide2('A2', 'deny')
assert(m2.ok === true, 'model mode: second decide ok')
assert(agent2.rec.cancel.length === 1 && agent2.rec.cancel[0][1]?.keepInbox === true, 'model mode opt-in: interrupt with keepInbox')
assert(agent2.rec.followup.length >= 1, 'model mode opt-in: notice delivered via followup')

const offOut = await tool2.execute({ action: 'interrupt', value: 'off' }, exec2)
assert(offOut.includes('已关闭'), 'model mode: model can opt out again')
assert((await pend2('m3', 'model cmd 3')) === 'rejected', 'model mode: third approval pended')
const m3 = await decide2('A3', 'deny')
assert(m3.ok === true && agent2.rec.cancel.length === 1 && agent2.rec.steer.length === 2, 'model mode opt-out: back to steer, no new interrupt')

const clearOut = await tool2.execute({ action: 'interrupt', value: 'clear' }, exec2)
assert(clearOut.includes('默认') && clearOut.includes('不打断'), 'model mode: clear returns to default no-interrupt')

const fixedOut = await tool.execute({ action: 'interrupt', value: 'on' }, { agent: { session: { id: 's1' } } })
assert(fixedOut.includes('固定值'), 'non-model config: model cannot override host setting')

// 定时提问：模型显式覆盖 timeout（变长或 -1）的调用在 pre-execute 被拒绝，不展示给用户；
// 省略 timeout 或等于锁定时长（20）则放行。
const askExec = (timeout) => ({
  callId: `q-${String(timeout)}`,
  agent,
  name: 'ask_user_question',
  arguments: { questions: [{ id: 'q1', question: '继续吗？' }], ...(timeout === undefined ? {} : { timeout }) },
})
const askLong = await pre(askExec(120))
assert(askLong?.kind === 'deny' && askLong.reason.includes('锁定为 20 秒'), 'ask timeout=120 is denied with lock reason')
const askForever = await pre(askExec(-1))
assert(askForever?.kind === 'deny', 'ask timeout=-1 is denied')
const askShort = await pre(askExec(10))
assert(askShort?.kind === 'deny', 'ask timeout shorter than lock is also denied (must omit)')
const askDefault = await pre(askExec(undefined))
assert(askDefault?.kind === 'allow', 'ask without timeout is allowed')
const askSame = await pre(askExec(20))
assert(askSame?.kind === 'allow', 'ask with timeout equal to lock is allowed')
assert((handlers.get('tools/pre-execute') ?? []).length >= 2, 'timed-questions registers its lock on tools/pre-execute')

for (const d of disposers) if (typeof d === 'function') d()
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
process.exit(failures === 0 ? 0 : 1)
