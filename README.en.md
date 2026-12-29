# dsh-deferred-approvals

Non-blocking interactions for DeepSeek Harness. Two halves in one bundle:

- **Approvals**: a tool that needs your permission is parked as a pending item (`#A1`, `#A2`, …)
  **and the model keeps working** in the same turn. You answer whenever you come back — the
  pending card sits where the native approval prompt appears, above the composer — and the
  approved call can be retried under a one-shot grant.
- **Questions**: `ask_user_question` in the standard preset switches to **timed mode**, so a
  question never freezes the turn (see [Timed questions](#timed-questions)).

Sessions with a parked approval show the same orange dot the native approval flow uses.

## Catalog permission scan explained

The plugin catalog's static scan flags "write files / read files / network access / environment variables". Each maps to a concrete use:

| Scan flag | Actual use |
| --- | --- |
| Write / read files | `timed.js` reads and self-heals `cordis.patch.yml` on preset drift (writes `.tmp` then renames atomically); no other file I/O |
| Network access | `client.js` only fetches same-origin `/api/deferred-approvals/*`; `REPO_URL` is just a user-clicked link |
| Environment variables | `timed.js` only reads `process.env.DSH_INSTALL_ROOT` to locate the install tree |

No telemetry, no reading `~/.dsh/.credentials.yaml`, no outbound data.

## The friction this removes

- One tool call waits for an approval click, so the whole turn sits idle while you are in a meeting or away from the desk.
- The model wants to ask "should I delete this file?", fears freezing the conversation, and guesses instead — a worse outcome than asking.

## After installing

- Anything needing approval returns "parked, not executed" immediately; the model keeps working. You clear the pending list once and it carries on.
- Questions wait at most 20 seconds, then the model continues; the question card stays and can be answered whenever.
- Approvals are session-scoped: another session cannot decide your pending items. Concurrent identical-parameter waits each get their own pending item and confirmation — one approval never releases another call.
- "Allow once" releases exactly one matching retry (a per-session, per-fingerprint one-shot grant queue, consumed on use); later or cross-session calls cannot reuse it.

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
4. **Decide**: allow once (a queue of session-scoped, fingerprint-matched one-shot grants
   with a 5-minute TTL each, consumed one per matching retry), allow every same-class
   request for this conversation, deny with a note, or
   dismiss.
5. **Deliver** (optionally interrupting): a host event (`source.kind = 'deferred-approval'`)
   wakes the model (`agent.followup`) or steers it at the next step boundary
   (`agent.steer`). When the model is mid-thinking and no tool is running, the in-flight
   turn is cancelled first (`agent.cancel({ keepInbox: true })`) so the decision is
   visible at once — the interrupted thinking stays in history as an `interrupted` message.
   Whether that interruption is allowed depends on `interruptOnDecision`:
   `true` always, `false` never, `model` (the default) lets the model decide (default: do not
   interrupt; the model opts in with `pending(action="interrupt", value="on")`, `off` turns
   it back off, `clear` returns to the default).
6. **Ledger**: every decision is recorded, so `pending` answers definitively ("already
   approved — do not cancel") and late clicks on an expired card are still honoured.
   Clicking the same button twice is idempotent.
7. **Expiry**: pending items expire after 15 minutes, silently, without waking the model.
8. **Offline**: a session that is not connected queues the decision for its next resume
   (capped, oldest dropped).

## The `pending` tool

The model gets one tool for the whole flow:

- `pending(action="list")` — current pending items, your own recent decisions (so it does
  not cancel something you already approved), the class rules you granted, and — in
  `model` mode — whether interrupting its thinking is currently allowed;
- `pending(action="cancel", id="A1", reason="…")` — withdraw a pending item (only when the
  model solved it another way or you said it is no longer needed; not while waiting);
- `pending(action="interrupt", value="on"|"off"|"clear")` — only effective when the host
  configured `interruptOnDecision: model`: let a user decision interrupt the model's
  current thinking (`on`) or keep the thinking and deliver at the next step boundary
  (`off`/`clear`). With a fixed `true`/`false` the call is refused and the host setting is
  reported instead, so the model knows it cannot override it.

## Configuration

Configured under the `deferred-approvals` row of the profile patch
(`~/.dsh/profiles/web/cordis.patch.yml`); `config` is merged over the defaults below.

| Key | Default | Meaning |
|---|---|---|
| `ttlMinutes` | `15` | Pending item lifetime in minutes; expired items are dropped silently |
| `grantMinutes` | `5` | One-shot grant lifetime after "allow once" |
| `softCapAway` | `20` | Pending cap while no client is connected; unlimited while one is |
| `forceAskPolicy` | `false` | Whether to flip an explicit `never` root-session policy back to `ask`. Off by default: when native asks nothing, the plugin does nothing |
| `requireLiveClient` | `true` | Hand back to the native approval flow when no Web client is connected |
| `excludeTools` | `[]` | Tool names whose approvals are never intercepted (e.g. `plugin_manager`) |
| `interruptOnDecision` | `model` | Whether a user decision may interrupt the model's thinking. `true` always, `false` never, `model` (default) = decided by the model via `pending(action="interrupt")` (default no interrupt) |
| `allowWaitIntent` | `true` | Let the model pick a wait tier (session-wide `pending(action="wait")` or per-call `[wait:…]`). Off = plain deferral only |
| `maxWaitMinutes` | `15` | Upper bound for timed wait tiers; longer values are clamped. `forever` is not capped |
| `sweepMs` | `20000` | Expiry sweep interval |

```yaml
- id: deferred-approvals
  config:
    ttlMinutes: 15
    softCapAway: 20
    interruptOnDecision: model
```

No `Config` schema is exported, so values are not validated at load time.

## Wait tiers (the model decides whether to wait)

Deferral is the default: an approval parks instantly, the tool returns "not executed", and the model keeps working. When the model genuinely wants the answer (e.g. it has nothing else to do), it can opt into a wait tier and skip the extra model step that a parked result costs:

| Tier | Behaviour | Model steps |
|---|---|---|
| `continue` (default) | Park and return "not executed"; model keeps working | 2 (park + decision delivery) |
| `2m` / `15m` | Hold the call for at most that long; execute on approval | 1 if approved in time; 2 on timeout |
| `forever` | Hold until the user answers (native blocking semantics) | 1 |

Precedence: per-call marker > session policy > default.

- **Session**: `pending(action="wait", value="continue" | "2m" | "15m" | "forever")` sets the policy for this session; `pending(action="list")` echoes it.
- **Per call**: put `[wait:2m]` / `[wait:15m]` / `[wait:forever]` / `[wait:continue]` (also `90s`, `10m`) in `justification`. The marker is stripped from the approval card and does not affect the argument fingerprint.

On timeout the tool result says it timed out and offers three choices: retry the same call marked `[wait:forever]`, do other work (the item stays parked and still notifies on approval), or `pending cancel`. A timed-out item stays pending, so a late approval still produces a one-shot grant and the usual retry notice.

## Requirements

- DeepSeek Harness 0.2.1 or newer with a Web profile.
- No runtime dependencies: Host uses `node:crypto` plus `tools` / `approval` / `agents` /
  `systemPrompt` (optionally `connection`, `typertGateway`); the Client uses `slots` /
  `locale` / `uiSession`.

## Install

```sh
dsh plugin --profile web add github:Haoming0311/dsh-deferred-approvals
```

## Tests

```sh
node test/run.mjs
```

Zero-dependency regression suite (Node ≥18, exit code 0 = all pass): parking
and result rewriting, the three delivery branches (interrupt / steer / followup),
fingerprint grants, ledger answers, late allow and late deny, double-click idempotency,
cross-session `sessionId` rejection, session-scoped same-parameter pending items,
separate confirmation for concurrent identical waits, `/state` exposing `decided`, class rules with batch
approval, the `interruptOnDecision: model` switch (default no interrupt / opt-in
interrupt / opt-out back to steer / `clear` / fixed-value refusal), and the wait tiers
(per-call marker overrides the session policy, inline approval without a host event,
timeout notice and retry, forever, abort while waiting).

## Known limitations

- **Pending items live in Host memory only**: a DSH restart drops them (the approvals were
  one-shot anyway; executed results stay in the session log).
- **Needs an `ask` policy plus a connected Web client**: with a `never` policy the approval
  service rejects before the waterfall, so the plugin never sees the request.
- **Retry matching uses the argument fingerprint**: the model must retry with the same
  effective arguments (`justification` / `description` / `timeoutMs` do not participate).
- **No shared pending item for identical parameters**: concurrent identical waits each
  get their own item and must be confirmed separately; one "allow once" grants a single
  matching retry and is consumed on use.
- **No auto-execution after approval**: the model retries the original call itself, so the
  tool call stays in the session log and the UI.
- **Interrupting only happens during pure thinking**: while a tool is running the decision
  falls back to the next step boundary, so a running command is never killed.
- **The model-side interrupt choice is in-memory per session**: after a restart it returns
  to the default (no interrupt) in `model` mode.
- `ask_user_question` is not managed by the approval half; it uses timed mode.

## Notes

- The Host half is loaded at startup; restart DSH after changing its source.
- The Client half appears as an orange badge and a "pending" count in the composer row,
  plus the native-style orange dot on sessions that have a parked approval.

MIT licensed.

## Timed questions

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

### Uninstall

Remove the bundle from the profile (`plugin_manager` action `remove_bundle`, target
`dsh-deferred-approvals`) to return both approvals and questions to native behaviour.

## Releasing (maintainers)

See **[RELEASING.md](RELEASING.md)** for the npm publish flow, committing to GitHub through
the REST API (plain `git push` is unreliable here), opening a PR, and the pitfalls list.

```sh
node test/run.mjs                      # 51 assertions, exit code 0 = pass
npm publish --dry-run --access public  # file list only, does not check credentials
npm publish --access public
npm view dsh-deferred-approvals version dist-tags --json
```
