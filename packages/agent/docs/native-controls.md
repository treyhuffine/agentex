# Native controls

What you can do with a chat besides sending the next message: read it, branch it, take turns back, add to the turn that is running, change its settings, and stop its background work. Each one uses the provider's own operation. Where a provider has none, you get a typed `unsupported`, never an imitation.

There are two places to look.

| | Works on | Use it for |
| --- | --- | --- |
| `providerConversations(provider)` | a saved conversation, by session id | read, fork |
| `sessionControls(session)` | a live session | revert, steer, reconfigure, background work |

`session.send()` also takes images and an output schema now. `send(string)`, queued sends, `cancel`, `interrupt`, resume and saved history work as they did.

```ts
import { getProvider, providerConversations, sessionControls } from "@agentex/agent";

const codex = getProvider("codex");
const conversations = providerConversations(codex);

const saved = await conversations.read(sessionId, { cwd });
if (saved.status !== "ok") throw new Error(saved.reason);
for (const turn of saved.value.turns) console.log(turn.id, turn.prompt);

// Try another approach from the second turn on. The original stays as it is.
const branch = await conversations.fork(sessionId, { kind: "before_turn", turnId: saved.value.turns[1]!.id }, { cwd });
if (branch.status === "ok") {
  const session = await codex.createSession!({ cwd, sessionParams: { sessionId: branch.value.sessionId } });
}
```

`pnpm demo:controls --provider codex --session <id>` does the same from a terminal, without running the model.

## Results

Every operation resolves to a `ControlResult<T>`. None of them throws.

| `status` | Meaning |
| --- | --- |
| `ok` | It worked. The result is in `value`. |
| `unsupported` | This provider, or the version installed, can't do it. |
| `rejected` | It can, but not this. `code` is `busy`, `closed`, `stale_turn`, `invalid_boundary`, `invalid_input` or `not_found`. Nothing changed. |
| `failed` | It was tried and didn't work. |

`failed` also has `mayHaveApplied`. It is `false` when the provider answered no, and `true` when nobody can say, such as a connection that dropped after the request went out. Read the conversation before you try again.

## Check what's supported

`provider.capabilities.controlPlane` and `provider.capabilities.conversations` are the most a provider can do. A live session's `controls.capabilities` is what this session can do, after checking the installed version. `probeCapabilities()` reports `conversations` for the installed version without starting a chat.

## Saved conversations

A conversation is a list of **turns**: something the person sent, and everything until they sent something else. A turn has an `id`, the `prompt`, and the provider's `messageIds`. Its `id` is what `fork()` and `revert()` take, on every provider, so nothing you build depends on whether the provider counts turns or messages.

On Codex, Claude and OpenCode, `(await result).conversationTurnId` is the turn a reply is in, so you can branch from it without reading the conversation first. Two messages sent while Claude was busy can end up in one turn, and then both results name it.

`native` holds the provider's own records, unchanged. `complete` is `false` when some turns aren't listed. After Claude compacts a conversation, for example, only the turns since then are.

`fork()` copies the conversation into a new one and returns its session id.

- `{ kind: "latest" }` copies all of it
- `{ kind: "after_turn", turnId }` keeps that turn and drops what follows
- `{ kind: "before_turn", turnId }` drops that turn too

Neither operation needs a live session, and neither disturbs one that is open. Both see what is saved, so during a turn they see the part written so far. Neither restores or copies files.

Pass the `cwd`, `env` and `config` you gave the session. Without the same `CODEX_HOME` or `CLAUDE_CONFIG_DIR`, for example, the conversation isn't found. Derived providers apply their own.

For importing conversations you don't have ids for, use [saved history](../README.md#discover-and-synchronize-provider-owned-saved-history). For replaying one into your own event log after a restart, use [`attachSession()`](../README.md#reattach-after-a-restart-durable-sessions).

## Take turns back

```ts
const result = await sessionControls(session).revert(turnId);
if (result.status === "ok") render(result.value.conversation.turns);
```

`revert(turnId)` drops that turn and everything after it from the live conversation, then reads the conversation back, so `value.conversation` is what the provider has now. The session has to be idle. A `send()` made while it runs waits for it.

**Files stay as they are.** So do Git state and running processes, and `filesRestored` is always `false`. On OpenCode a revert can stop the provider's own background jobs, which `revertMayStopBackgroundTasks` says.

## Add to the turn that is running

```ts
const controls = sessionControls(session);
const turnId = controls.activeTurnId;
if (turnId) await controls.steer("Look at the failing tests first.", turnId);
```

`steer()` adds to the turn you name and to no other. If it has ended, you get `stale_turn` and nothing is sent. That is the difference from `send()`, which queues or starts another turn. A tool that is already running may finish first: see `steeringInterruptsTools`.

## Images and structured output

```ts
const { result } = await session.send({
  content: [
    { type: "text", text: "What is wrong with this screen?" },
    { type: "image", source: { type: "file", path: "/absolute/screen.png" } },
  ],
  outputSchema: { type: "object", properties: { problem: { type: "string" } }, required: ["problem"], additionalProperties: false },
});
console.log((await result).structuredOutput);
```

An image is `base64` with a `mediaType`, a `file` with an absolute path, or a `url`. `capabilities.imageSources` lists which ones a session takes. If it can't take one part, `send()` throws `SessionMessageError` before any of the message goes out.

`capabilities.structuredOutput` says when a schema can be chosen:

- `"message"`: with each `send()`, or for every turn with `config.outputSchema`
- `"session"`: with `config.outputSchema` when the session starts. `restartSession()` changes it, and `outputSchema: null` goes back to plain answers.
- `false`: not at all

`execute()` takes `config.outputSchema` too, on Claude, Codex and Antigravity. A provider that can't hold an answer to a schema refuses it, instead of ignoring it and answering in prose.

## Change settings

```ts
await sessionControls(session).reconfigure({ model: "gpt-5.5", effort: "high" });
```

`reconfigure()` changes `model`, `effort`, `thinking`, `modeId` or `serviceTier` without a restart, for the ones in `capabilities.liveConfiguration`. If one of them isn't in that list, nothing changes. A provider that takes them one at a time can still refuse a later one, and then `mayHaveApplied` is `true`. `applied` is what the provider settled on, and `mode` says whether it took effect at once (`live`) or from the next turn (`next_turn`).

`restartSession()` does the rest: it closes an idle session and reopens the same conversation with other settings, without running the model. `capabilities.restartConfiguration` lists what it can change.

```ts
const restarted = await restartSession(provider, session, context, { outputSchema });
if (restarted.status === "ok") ({ session, context } = restarted.value);
```

What `reconfigure()` changed carries over. A setting the provider wouldn't apply is refused, and so is a restart that would lose one: everything that can be checked is checked before closing. If reopening fails, the old session is closed and its conversation is still saved under the same id. Approvals that were waiting are gone.

## Background work

- `stopTask(taskId)` asks one [`background_task`](../README.md#stopping-one-background-task) to stop. `accepted` means the provider took the request. The task's own event says when it has stopped. `session.stopTask()` is the same call with a yes-or-no answer.
- `listBackgroundProcesses()` and `terminateBackgroundProcess(id)` cover commands that Codex leaves running. The ids are Codex's, not process ids, and they are not `background_task` ids, which on Codex are its subagents.

## Provider support

| Provider | Read and fork | Revert | Steer | Images | Output schema | Change without a restart | Background work |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Codex | Yes | Yes | Yes | base64, file | each message | model, effort, service tier, mode | list and end commands |
| Claude | Yes, with the Agent SDK | No | No | URL, base64 | session | model, effort | stop one task |
| OpenCode 2 | Yes | Yes | No | base64, file | No | model, effort, mode | stop one task |
| OpenCode 1 | Yes | No | No | base64 | each message | model, effort, mode | No |
| Pi | Yes | No | No | base64 | No | No | No |
| Gemini, Copilot (ACP) | No | No | No | base64, if the agent says so | No | what the agent offers | No |
| Antigravity | No | No | No | No | session | No | No |
| Cursor | No | No | No | No | No | No | No |
| Process, OpenClaw | No sessions | | | | | | |

`restartSession()` reopens a conversation on every provider that can resume, and changes these:

| Provider | Change with a restart |
| --- | --- |
| Codex | model, effort, service tier, mode, plan mode, output schema |
| Claude | model, effort, service tier, plan mode, output schema |
| OpenCode | model, effort, mode, plan mode, and on OpenCode 1 the output schema |
| Pi | model, thinking |
| Gemini, Copilot (ACP) | mode. Change the rest with `reconfigure()`. |
| Antigravity | model, effort, mode, plan mode, output schema |
| Cursor | model, mode, plan mode |

**Codex.** Agentex asks the installed binary for its own protocol once per version, and offers what is in it. Without that, chat works and these controls stay off. Reading and forking use a short-lived app-server, because a fork made inside a live session's process stays locked to it. Reverting needs a saved thread in Codex's current history format. Ending background commands is experimental in Codex. A mode Codex doesn't offer leaves the default, when a session starts and when it restarts. `reconfigure()` refuses one.

**Claude.** Reading and forking need the optional package `@anthropic-ai/claude-agent-sdk` in your project. It neither starts Claude nor runs the model ([why it is used only for this](claude-sdk.md)). A message sent while Claude works either joins the running turn, usually after a tool, and gets that turn's answer, or waits and gets its own. The session stays busy until both are answered.

**OpenCode.** Reverting and stopping a task need OpenCode 2.4.1 or later. If someone has an unfinished revert open in OpenCode itself, `revert()` answers `busy`, since replacing it could restore files. OpenCode 2 keeps the mode with the conversation, so leaving plan mode with `planMode: false` goes to the mode OpenCode starts in.

**Pi.** Pi can change the model and thinking level of a running session, but that also changes the person's default for every other Pi session, so use `restartSession()`. Its steering names no turn, so a message that just missed one would wait for the next. A fork keeps only turns the agent has answered.

**ACP.** Images, settings and resume come from what the agent advertises when it starts, not from its name. An agent that settles on another value than you asked for has that value in `applied`.

## Custom providers

Everything here is optional on `ProviderModule` and `AgentSession`, and both helpers answer `unsupported` for a provider without it. To add support, declare `capabilities.conversations` and set `conversations` with `createConversations()`, and give a session its `controls` with `createSessionControls()`. They do the shared checks, and your code does the native work. Throw `ControlFailure` to answer with a particular result.

## Tests

`pnpm test` runs one contract over every provider (`tests/conformance`) and each provider's requests against stand-ins.

`pnpm test:real-controls` runs the real Codex, Claude Code, OpenCode 1 and 2, and Pi against a model server inside the test. It needs no account and no network, costs nothing, and keeps to temporary folders. It skips a CLI that isn't installed. Run it when you change a provider's controls or update a CLI. The real Gemini, Copilot, Cursor and Antigravity are not covered.

## Provider references

- [Codex app-server protocol](https://learn.chatgpt.com/docs/app-server)
- [Claude Agent SDK TypeScript reference](https://platform.claude.com/docs/en/agent-sdk/typescript)
- [Agent Client Protocol](https://agentclientprotocol.com/protocol/overview)
- [Pi RPC commands](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/rpc-commands.md)
- [OpenCode server API](https://opencode.ai/docs/build/api)
- [Antigravity headless CLI](https://antigravity.google/docs/cli/headless)
