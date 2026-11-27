# MCP bridge — plugin detail

`@local/dsh-mcp-bridge` is a Host plugin for the DeepSeek Harness Desktop app (verified against `0.2.2-rc.3`). It is not a server product and not a separate daemon: the bundle patch inserts one Cordis row, and while that row lives, the plugin serves the Model Context Protocol from inside the Host process so external MCP clients can drive the sessions the desktop window is showing.

Everything the plugin owns sits under one `ctx.effect` in `index.js`: the listener, the interaction gate, the published discovery record, and the per-session mode store. Disposing that effect aborts in-flight waits, settles every suspended approval and question, closes the listener, and only then retires the discovery record.

## Architecture

```
external MCP client (Antigravity, Claude Code, Codex, Cursor, …)
  ├── stdio proxy: bin/dsh-mcp-stdio.mjs      (client launches it as its command)
  └── Streamable HTTP: POST http://127.0.0.1:<port>/mcp  (Authorization: Bearer <token>)
            │
            ▼
src/http-server.js     loopback listener · Host/Origin/bearer checks · 32 MiB body cap
                       · JSON response, or one SSE message event for a long call
            │
            ▼
src/mcp-server.js      JSON-RPC 2.0 dispatch · MCP capabilities and result envelopes
            │
            ▼
src/mcp-tools.js       tool + resource catalog, hand-written schemas, argument validation
            │
            ▼
src/dsh-ops.js         thin wrappers over live Cordis services (sessionController,
                       commands, jobs, subagents, userQuestions, workspaceRegistry, …)
            │
            ▼
DSH Host  ───────────►  the same session log and the same GUI state
            ▲
            │
src/interaction-gate.js   approval/request and user-questions/request, prepended
                          ahead of the desktop forwarder
src/state-store.js        serialized modes/reuseKeys/tracked state file
src/session-lifecycle.js  exact existence checks, orphan GC, sweeper, guarded delete
```

Supporting files: `src/config.js` normalises the row config without throwing; `src/discovery.js` owns `~/.dsh/mcp-bridge.json` (address and token) and the version-1 `~/.dsh/mcp-bridge-state.json` schema; `src/state-store.js` is the single serialized read-modify-write owner of that shared state (`modes`, `reuseKeys`, `tracked`); and `src/session-lifecycle.js` owns exact existence checks, orphan GC, ephemeral sweeping, safe archive and guarded delete. State and discovery files are mode `0600` and written atomically through a temp file and rename.

The MCP surface is server-side only: `initialize`, `ping`, `tools/list`, `tools/call`, `resources/list`, `resources/templates/list`, `resources/read`, `prompts/list` (always empty), and `logging/setLevel` (accepted and ignored). Unknown methods answer `-32601`, as the specification requires, and the server advertises the three protocol revisions `2025-06-18`, `2025-03-26`, and `2024-11-05`. After `initialize` the `MCP-Protocol-Version` request header is checked against that list — an unknown revision answers `400` with a JSON-RPC error instead of being guessed, while a missing header is accepted for older clients. Three resources are exposed: `dsh://status`, `dsh://workspaces`, and the template `dsh://sessions/{sessionId}/summary`.

`tools/list` is recomputed on every request. The optional `zcodeWorkflow` service (provided by `@local/dsh-workflow-zcode`) adds five workflow tools when `exposeZcodeTools` is `'auto'`; no import, no `inject`, and a profile without that plugin still lists exactly 27. When the service appears or disappears, the bridge publishes `notifications/tools/list_changed` on every open `GET /mcp` SSE stream. `GET /mcp` requires an initialized `mcp-session-id` and `Accept: text/event-stream`; it is the server-initiated notification channel, not a second request endpoint.

## One `dsh_send_message` call (`wait` defaults to `true`)

1. The client sends `tools/call` (HTTP `POST /mcp` with the bearer token, or the same frame through the stdio proxy). The HTTP layer checks the `Host` header, any `Origin`, the token, and the body size before a byte reaches the protocol layer.
2. `src/mcp-server.js` dispatches the JSON-RPC message; `src/mcp-tools.js` validates the arguments against the tool's schema (required keys, primitive types, enums, unknown-key rejection) and rejects bad input as a tool error, not a protocol error.
3. `ops.sendMessage` refuses an empty message, samples the session cursor, and admits the prompt through `sessionController.prompt` as a `queue` (default) or `steer` message — an ordinary user message in the session log, the same kind of record the desktop window's own input writes.
4. Because `wait` defaults to `true` (`wait !== false`), the session (and its root) is marked as MCP-active *before* admission, so an approval requested by the very first tool of the turn already routes to this bridge. It then waits by racing `sessionController.wait`, the gate's activity watcher, and a deadline. (Explicit `wait: false` skips waiting and returns `reason: "queued"`, `turnSettled: false`, plus a `monitoring` directive instructing the caller to immediately monitor with `dsh_wait_session`.)
5. The turn runs in the real session. Every message, tool call, subagent, and result is written to the same log the desktop window renders, so the GUI shows the external agent's work as it happens.
6. If the turn settles, the call returns `reason: "idle"`, `turnSettled: true`, the cursor, and the assistant output produced after the sampled cursor.
7. If it does not settle inside the caller's budget (`timeoutMs`, default `defaultWaitMs`, capped by `maxWaitMs`), it returns `reason: "timeout"`, `turnSettled: false`, `monitoring.nextTool: "dsh_wait_session"`, state, and output so the caller keeps monitoring with `dsh_wait_session` using the returned cursor instead of re-prompting or stopping early.

### The settlement and monitoring contract

A caller must be able to tell "the turn finished" from "my wait slice ended". Every result that can leave work running therefore carries two derived fields, computed from `sessionController.state` plus this bridge's suspended interactions:

| Field | Derivation |
| --- | --- |
| `turnSettled` | `true` only when `state.running === false`, `state.queue` is empty, and `state.pendingInput` is empty **and** no bridge interaction is suspended for the session. |
| `monitoring` | When `turnSettled` is `false`: `{ required: true, reason, nextTool, nextArgs, instruction }`. `reason` names the unsettled shape (`running`, `queued`, `timeout`, `input-required`, `responded`, `subagent-queued`, `subagent-interrupted`) and `nextTool`/`nextArgs` are directly callable. |

`reason: "queued"` is used for an explicit `wait: false` (`dsh_send_message` returns `{ accepted: true, waitSkipped: true, reason: "queued", turnSettled: false, monitoring }`) and for a session that is not running but still holds queued work. `reason: "responded"` is returned after an interaction is answered, because the turn resumes asynchronously. `dsh_run_command`, `dsh_manage_queue` and `dsh_cancel_session` compute the same pair after the action, since a command or a steering edit can resume the model and a cancellation can still be winding down. `dsh_prompt_subagent` and `dsh_interrupt_subagent` report `turnSettled: false` with a `dsh_list_subagents` directive while the child is still running — a subagent child log has no `dsh_wait_session` equivalent.

### When an approval fires mid-turn

1. The agent's tool asks for permission; the Host runs the `approval/request` waterfall. The gate is prepended, so it decides first instead of the desktop forwarder.
2. Under `mcp` (or `auto` with no live window / an active MCP wait), the gate suspends the request and returns an unresolved promise. The approval is not answered by anyone else.
3. The suspended interaction wakes the waiter from step 4, so the HTTP call returns promptly with `reason: "input-required"`, `turnSettled: false`, `monitoring`, and the pending interaction — the caller does not burn its whole timeout.
4. The client calls `dsh_list_pending_interactions` to read the id, tool name, reason, and (for questions) every prompt with its options.
5. The client calls `dsh_respond_interaction` with `outcome: "allowed-once" | "rejected" | "cancelled"`, or with `answers` for a question. The suspended promise settles inside the Host, the same turn continues with that decision, and the response includes `turnSettled: false` with `monitoring.nextTool: "dsh_wait_session"`.
6. The client keeps calling `dsh_wait_session` with the cursor from step 3 until `reason: "idle"` and `turnSettled: true` to learn how the turn ended.

A question takes the same path through `user-questions/request`: suspend, report `input-required`, answer, continue. Plan review raised by `exit_plan_mode` arrives as a question whose intent is `plan-review`, and accepts `approve` plus optional `feedback`. A timed question that expired into a `continued` state is listed too and can be answered by `sessionId` + `callId`: the answer batch is keyed by **each question's own id** (the bridge looks the open call up through `userQuestions.continued` instead of reusing the call id, which the host would reject), a multi-question call needs a full `answers` batch, and a continued question cannot be cancelled — it is already outside its foreground wait, so answering it is the only completion.

## The interception contract

The gate registers two waterfall listeners with `prepend: true`:

```js
ctx.on('approval/request', onApprovalRequest, { prepend: true })
ctx.on('user-questions/request', onUserQuestionRequest, { prepend: true })
```

`@deepseek-ai/dsh-api-remotes` already listens to both events to forward them to the Electron window. Prepending puts this bridge in front of that forwarder; returning a value claims the request, and calling `next()` hands it on to the desktop UI. Exactly one of them answers, because the mode decision is made once, at the top of the waterfall.

Modes are bound per **root** session, not per child: an external agent driving a session inherits the policy of the session a human is actually driving. `rootSessionIdOf` asks the live subagent tree first (`ctx.get('subagents').rootOf(agent)`), falls back to the header (`origin: 'subagent'` plus `parentSession`) for a cold or detached child, and otherwise uses the session's own id. A plain fork keeps its own policy.

Bindings live in `statePath` and are checked on each decision. Invalid, unreadable or corrupt state is not treated as an empty policy: approvals require an MCP decision until the file is repaired. `dsh_set_interaction_mode` writes a binding; `default` clears it. Sessions without a binding use the row's `interactionMode`.

`statePath` is shared by three namespaces: `modes`, `reuseKeys` and `tracked`. A serialized in-process store reloads on a changed disk signature and the gate updates a single mode key, preserving sequential external/hot-reload edits. Failed writes are rejected and not replayed; invalid state fails closed. This is not a cross-process file lock, so simultaneous independent writes are not guaranteed to merge. The file remains version `1` and mode `0600`. Startup and periodic orphan GC checks each entry with `sessionPersistence.stat(id)`; a storage error is `unknown`, not `missing`. The sweeper only archives cold, idle, unpinned, pending-free sessions. `dsh_cleanup_sessions` applies the same guards; `delete` requires an already-archived cold session plus `confirm: true`, canonicalizes the directory under `$DSH_HOME/sessions`, refuses symlinks/outside paths, removes an empty project parent, cleans bridge state and registry entries, and reports freed bytes. Caveat: the persistence service has no lease-aware deletion API, so a writer in another DSH process cannot be excluded atomically and removing a held `session.lock` inode can invalidate its lease.

The `auto` rule is: MCP when no desktop client is attached (`typertGateway.hasLiveClient()`), or while at least one MCP wait owns the session; the desktop window otherwise. `auto-approve` answers approvals as `allowed-once` and sends questions through the `auto` rule, because a multiple-choice answer is a user decision and is never guessed. An approval in a session whose approval policy is `never` never reaches this waterfall at all, so no mode can turn that rejection into a grant.

## Failure and settlement

- **Approvals** settle `cancelled` when the host aborts the request while it is suspended, and also when the plugin unloads. A request whose signal was already aborted returns `cancelled` immediately instead of publishing a dead interaction.
- **Questions** reject with a `UserQuestionError` carrying `ASK_ABORTED` on abort or unload, so the model sees a clean exit; a caller passing `cancel: true` settles the question as `ASK_CANCELLED` instead.
- **Bad input settles nothing.** An answer batch naming a question that does not belong to the interaction, or answering one twice, is refused with `BAD_ANSWER` and the interaction stays open. An unknown or already settled id is `UNKNOWN_INTERACTION`.
- **Teardown order** is abort the plugin lifetime → `gate.dispose()` (settle everything) → await the start promise → close the listener → retire the discovery record. Nothing is left dangling for a reloaded plugin to inherit, which would otherwise wedge the agent loop of the session that asked.
- A failed bind is not fatal: the plugin logs a warning, retries on an ephemeral port, and publishes the port it actually got.

## Security model

The endpoint can approve tool calls and drive sessions, so the transport is deliberately strict:

- **Loopback only.** The listener binds `127.0.0.1`; the config layer refuses any other host and normalises `localhost` / `::1` to `127.0.0.1`.
- **Owner-only discovery file.** `~/.dsh/mcp-bridge.json` is written atomically with mode `0600` (and re-chmodded after the rename), so the bearer token is not world-readable.
- **Bearer token.** 32 random bytes by default, reused across restarts so configured clients keep working, compared with `timingSafeEqual`; a length mismatch is rejected without comparing.
- **DNS-rebinding guard.** The `Host` header must name the bound loopback address and port; a present `Origin` must be `http://127.0.0.1:<port>` or `http://localhost:<port>`; anything else is `403` before routing.
- **Bounded input.** Request bodies are capped at 32 MiB (`413`), the content type must be JSON (`415`), and a malformed body answers a JSON-RPC parse error rather than crashing the Host.
- Transport sessions are pruned after two hours idle; `DELETE /mcp` ends one explicitly; an unknown `mcp-session-id` is `404`.

## Version gating

`package.json` declares `engines.dsh: ">=0.2.2-rc.1 <0.3.0"` and `engines.node: ">=20"`. The DSH version range is what decides plugin compatibility for the Host (an unmet requirement blocks installation and activation); the code performs no version check of its own at runtime, and it publishes `process.env.DSH_VERSION` into the discovery record when the Host sets it.

## Limitations

- **No server-initiated stream.** There is no SSE channel for server-to-client messages, so `GET /mcp` and `HEAD /mcp` answer `405` with `Allow: POST, DELETE, OPTIONS`, and `initialize` advertises `resources.subscribe: false` and `tools.listChanged: false`. The SSE story is one-directional: a long request is delivered as a single `message` event with keep-alive comments.
- **No re-approval of a `never` policy.** A session configured to never ask rejects the tool before the approval waterfall, and this plugin cannot override that.
- **Archived-session bookkeeping is registry-only.** Archive, unarchive, pin, and unpin go through `workspaceRegistry` (`archiveSession`, `unarchiveSession`, `pinSession`, `unpinSession`); the plugin reads no archived-session state beyond what that API and `registry.list()` return.
- **No GUI settings panel.** Configuration is the Loader row's `config`, plus the two files under `~/.dsh`; there is nothing to click in the app.
- **No hot reload for source changes.** The desktop profile mounts `@deepseek-ai/dsh-hmr` with `config.root: []`, so it watches no module roots, and the bundle is installed as a `link:` inside the profile's `node_modules`. Editing plugin files does not reload the Host plugin: toggle the row off and on (or restart the app) to load a fresh module generation; the listener rebinds to the same port and the discovery token is preserved, with only `instanceId` changing.
- **Actor transcripts bypass the subagent catalog.** ZCode actors are created with `agents.create({ meta: { origin: 'subagent', parentSession } })`, so the session controller refuses a direct `session` address and the subagent address needs a catalog descriptor those actors do not have. `dsh_read_events` therefore falls back to `sessionPersistence.open(child, 'read')` when the controller answers `subagent/catalog-diagnostic` / `session/agent-busy`, and still requires the stored header's `parentSession` to match the supplied parent. The fallback returns a trailing event window, not a message-aligned controller page.
- **The optional workflow tools depend on another plugin.** `prompts/list` is empty and `logging/setLevel` is accepted but ignored. With `exposeSubagents: false` the three subagent tools are not advertised at all; when they are, `dsh_prompt_subagent` only accepts a continuable child in the same subagent tree. The five `dsh_zcode_*` tools exist only while `zcodeWorkflow` is present (or when `exposeZcodeTools: true` is forced), and they cannot inspect a run after its journal is deleted.
- **Long waits need matching budgets.** `dsh_send_message(wait: true)` holds the HTTP call open. The bundled stdio proxy scales its forwarding budget from the call's own `timeoutMs` (+30 s, 60 s default, 15 min ceiling), so it does not race a legitimate wait; the MCP client's own timeout is still the caller's to raise.

### Forwarding policy of the stdio proxy

The proxy distinguishes three failure shapes instead of treating every error as "the app went away":

| Failure | Meaning | Action |
| --- | --- | --- |
| connect error (`ECONNREFUSED`, `ENOTFOUND`, …) | the request never reached the host | reconnect, then re-send |
| `HTTP 404` (unknown transport session) | the request was rejected before dispatch | forget the session, re-initialize, re-send |
| `HTTP 401`/`403` | wrong token or disallowed Host/Origin | answer `-32001`; retrying cannot help |
| timeout, reset, `HTTP 5xx` | the outcome is **unknown** | never replay a `tools/call`; answer `-32002` telling the caller it may already have run |

Replay is limited to methods whose repetition cannot duplicate a side effect (`tools/list`, `resources/*`, `prompts/list`, `ping`) plus `tools/call` in the two provably-not-executed cases, and each request may be re-sent at most twice. This exists because a silently replayed `dsh_send_message` would appear twice in the same session, which is worse than an error.