# Native session controls

`sessionControls(session)` exposes typed native conversation and process operations. Existing `send(string)`, concurrent-send behavior, `cancel`, `stopTask`, resume, saved history, model selection, plan events and background task events retain their existing meaning. Those features predate this API.

```ts
import { getProvider, sessionControls } from "@agentex/agent";

const session = await getProvider("codex").createSession!({ cwd: process.cwd() });
try {
  const controls = sessionControls(session);
  // Runtime capabilities describe this binary, protocol, and session.
  if (controls.capabilities.fork.includes("turn")) {
    const fork = await controls.fork({ kind: "turn", id: "native-completed-turn-id" });
    if (fork.status === "ok") console.log(fork.value.sessionId);
  }
} finally {
  await session.close();
}
```

The static `provider.capabilities.controlPlane` is an upper bound. Read `session.controls.capabilities` (or the helper) after opening the session for effective support. A missing binary feature, SDK, negotiated attachment type or native history format reduces support. Third-party providers and sessions compiled before this addition remain valid; the helper supplies typed unsupported results for missing controls.

From `packages/agent`, run `pnpm demo:controls --provider codex --session <native-id>`
to inspect an existing conversation without inference. The example also accepts
one explicit fork boundary; run it without required arguments to see usage.
For the optional Claude history surface, install a compatible
`@anthropic-ai/claude-agent-sdk` in the host project. See the
[Claude SDK implementation choice](claude-sdk.md).

Every operation returns `ControlResult<T>`: `ok` includes its native outcome, `unsupported` explains unavailable semantics, `rejected` identifies a closed/busy session, stale turn or invalid boundary, and `failed` reports a native/transport failure. An uncertain mutation can report `mayHaveApplied: true`; inspect authoritative native history before retrying it. Unsupported operations do not fall back to prompting a model or modifying transcript files.

## Provider support matrix

This is the implemented upper bound. Runtime gates below can reduce support.
“No” returns typed unsupported. Text parts remain usable for every session provider.

| Provider | Fork boundary | Snapshot | Conversation revert | Expected-turn steer | Image sources / structured output | Configuration without restart | Background controls |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Claude | latest, through message | Official SDK active chain | No | No | URL, base64 / startup schema | model live; effort next turn | native task stop |
| Codex | latest, through completed turn | native full/paginated history | before turn, persistent paginated only | Yes, native expected turn and echoed acceptance | URL, base64, file / per-message or configured schema | model, effort, service tier, mode next turn | experimental native list/terminate |
| OpenCode | latest, before message | native messages | before message on v2.4.1+, `files:false`, no existing staged revert | No | v1 base64; v2 URL, base64, file / v1 schema-gated structured output; v2 No | model, effort, mode next turn | experimental owned-job stop on proved v2.4.1+ |
| Pi | before selected user message, isolated native worker | native messages plus fork selectors | No | No | base64 / No | model, thinking live, acknowledged and read back | No |
| Gemini (ACP) | No | No | No | No | negotiated base64 / No | negotiated model, mode, thinking | No |
| Copilot (ACP) | No | No | No | No | negotiated base64 / No | negotiated model, mode, thinking | No |
| Cursor | No | No | No | No | No / No | explicit restart/resume | No |
| Antigravity | No | No | No | No | No / startup schema | explicit restart/resume | No |
| OpenClaw | no persistent session transport | No | No | No | No / No | No | No |
| Process | no persistent session transport | No | No | No | No / No | No | No |

Claude fork/snapshot require the optional official SDK and its corresponding
exports; schema changes require restart/resume. Codex verifies method membership
and parameter/response fields in the selected binary's generated experimental
TypeScript protocol. Its background API is experimental, and legacy/ephemeral
history cannot be reverted. OpenCode's version gate protects its conversation-only
revert contract; an existing staged revert is refused because native cleanup can
otherwise restore files even when the new request says `files:false`. Pi's native
fork switches its owning RPC session, so Agentex uses a separate resumed worker
and closes that worker after obtaining the new persisted session file.

OpenCode V1 output uses native `format: {type: "json_schema", schema}` only when
the selected server's OpenAPI document proves support; native `info.structured`
is retained in `TurnResult.structuredOutput`. V2 currently lacks that operation.
Experimental OpenCode task cancellation first lists running jobs owned by the
session and targets the resolved native job id; it never cancels another
session's job or treats an acknowledgment as a terminal event.

ACP image and configuration support come from the live handshake/configuration
options, not the provider name. Native `session/load` negotiation also determines
safe restart/resume support. Antigravity schema support requires its selected
binary to advertise `--json-schema`. Runtime support describes a protocol, not
whether a particular model/account will accept an image, schema, effort or tier.
No provider claims that approval callbacks survive restart.

## Conversation boundaries and readback

Fork `turn` and `message` boundaries include the identified completed turn/message. `before_message` excludes the named message; `latest` copies the native head. A successful fork returns a new resumable native session id and preserves the original session. Resume the returned id explicitly through that provider's ordinary `createSession({ sessionParams: { sessionId } })` path.

Revert `before_turn` and `before_message` boundaries remove the named boundary and subsequent conversation history. The result includes an authoritative native snapshot and `filesRestored: false`. It does **not** restore files, Git state, worktrees, checkpoints or running processes. Stop relevant native tasks separately. OpenCode's native revert may cancel provider-owned CodeMode background jobs; `revertMayStopBackgroundTasks` reports that consequence even though files remain unchanged. Codex does not automatically stop independent background terminals. History controls require an idle session. Boundary ids come from native snapshots or native stream events; never substitute local message indexes or host UUIDs unless the provider identifies them as native ids.

Snapshots preserve native content in `native` and `entries[].native`, including structured content. `entries` provides native boundary selectors; Pi exposes its forkable user-message entry ids there and keeps the full messages in `native`. They do not reconstruct a conversation from streamed text. `complete: false` means omitted history still exists; use the native cursor/read API for further pages. Native history-format restrictions are enforced, including Codex's persistent paginated-history requirement for revert. Agentex never substitutes the removed `thread/rollback` method.

## Steering and structured messages

```ts
const controls = sessionControls(session);
const expected = controls.activeTurnId;
if (expected && controls.capabilities.steering) {
  const accepted = await controls.steer({
    content: [{ type: "text", text: "Focus on the failing tests first." }],
  }, expected);
  if (accepted.status === "ok") console.log(accepted.value.turnId);
}

const sent = await controls.sendMessage({
  content: [
    { type: "text", text: "Describe this image." },
    { type: "image", source: { type: "file", path: "/absolute/image.png" } },
  ],
});
if (sent.status === "ok") console.log(await sent.value.result);
```

Steering is an explicit same-turn operation. It includes the expected native turn id and returns an acceptance correlated to that id. A native race after the local check can still reject it. Ordinary concurrent sends and provider queues are not a steering acknowledgment. Tool interruption is described by `steeringInterruptsTools`; acceptance does not promise a running tool has stopped.

Image sources are `url`, `base64` (`data` plus `mediaType`), and local `file` (`path`). Check `imageSources` before sending. Parts travel through the native persistent-message protocol; unsupported parts are rejected together, without sending a partial text-only message. Provider/model limits, image validity and image access remain native validation concerns.

`SessionMessage.outputSchema` requests native schema-constrained output where supported. Codex constrains the native final response text. Claude and Antigravity bind their schema through `ProviderConfig.outputSchema` at startup; a per-message schema must match that configuration, and native `structured_output` is exposed as `TurnResult.structuredOutput` (also `ExecutionResult.structuredOutput` for Antigravity one-shot runs). Agentex does not parse free-form text into a claimed structured result.

## Configuration and background work

`controls.reconfigure(changes)` applies only the fields listed by `liveConfiguration`. Its result states `mode: "live"` or `"next_turn"`; it never silently restarts. Use `restartSession(provider, session, originalContext, changes)` to explicitly close an idle session and resume its native id with changed configuration. No inference prompt is sent. A failed replacement leaves the old handle closed and returns `restart_failed`; preserve the native id and context for retry. Outstanding approval callbacks do not survive this restart. Endpoint/auth/MCP changes continue to use the existing startup configuration paths.

The restart helper's `RestartConfiguration` also accepts `outputSchema`, for
example `restartSession(provider, session, context, { outputSchema: newSchema })`.
That startup-bound setting is intentionally absent from live reconfiguration.

`listBackgroundProcesses()` and `terminateBackgroundProcess(id)` operate on native process ids, not OS PIDs or tool item ids. Codex's experimental background-terminal APIs require schema support from the selected binary and experimental protocol opt-in. `controls.stopTask(id)` exposes Claude's native task-stop acknowledgment and OpenCode's proved, owned-job cancellation, while the legacy boolean `session.stopTask(id)` stays callable. An accepted stop is not authoritative terminal status; consume the subsequent native lifecycle event. `terminalStatus` describes the provider's status source, and does not promise every process has emitted a terminal event.

## Verification

The lazy-loading architecture remains: native session implementations, protocol
schema probes and the optional Claude SDK load only on use. This specification
adds seven small contract/capability leaves to the measured bare-barrel graph,
raising its exact module budget from 54 to 61. Packaging tests continue to forbid
eager native transports and SDKs, and enforce that revised budget.

`tests/conformance/adapter-contract.ts` is shared by every built-in session transport (Claude, Codex, OpenCode, Pi, Cursor, Antigravity, Gemini and Copilot). The registry test also covers the sessionless Process and OpenClaw providers. Deterministic protocol peers exercise string and structured-text callers, unsupported operations, stale steering, transport/process crash, hung turns, interrupt, duplicate terminal notifications, symlink cwd and available permission/question round trips. Handshake transports also exercise abort during hung startup. Provider-specific tests verify exact native requests, history boundaries, readback, schema gates and worker deadlines.

No conformance test calls a paid model. Live verification and its limits are recorded in the PR; protocol fixtures prove library behavior, not account/model availability.

## Native references

- [Codex app-server protocol](https://learn.chatgpt.com/docs/app-server)
- [Claude Agent SDK TypeScript reference](https://platform.claude.com/docs/en/agent-sdk/typescript)
- [Agent Client Protocol](https://agentclientprotocol.com/protocol/overview)
- [Pi RPC commands](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/rpc-commands.md)
- [OpenCode server API](https://opencode.ai/docs/build/api)
- [OpenCode V1 structured output](https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/v1/content/sdk.mdx)
- [Antigravity headless CLI](https://antigravity.google/docs/cli/headless)

T3 Code informed the separation of adapter controls, native session ownership and a reusable conformance contract. Application policy, cross-provider conversation transfer, account routing and file checkpoint restoration remain outside this library API.
