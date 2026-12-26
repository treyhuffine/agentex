# Claude provider and the official Agent SDK

Agentex has one `claude` provider. Its live transport drives the selected,
unmodified Claude Code binary over stream-json. The optional official
`@anthropic-ai/claude-agent-sdk` supplies only `getSessionMessages` and
`forkSession`, for reading and forking saved conversations
([native controls](native-controls.md)). Each runs in a short-lived child process.

The SDK is a legitimate internal implementation option: it runs Claude Code's
binary and agent loop, rather than implementing a separate model/tool loop.
It can select an existing binary through `pathToClaudeCodeExecutable`.
[Official SDK overview](https://code.claude.com/docs/en/agent-sdk/overview),
[TypeScript reference](https://code.claude.com/docs/en/agent-sdk/typescript).

## Compare equivalent configurations

An SDK transport replacement must use the same binary version, working directory,
environment, settings, and permissions. Comparing defaults would change behavior:
SDK `query()` uses a minimal system prompt unless the `claude_code` preset is
selected. A matching implementation would use
`systemPrompt: { type: "preset", preset: "claude_code", append: instructions }`.
[System prompt behavior](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts).

| Concern | Current provider | Requirement for an equivalent SDK implementation |
| --- | --- | --- |
| Binary | `findBinary` honors `config.command`, including command prefixes | Resolve the same command; use the explicit executable and preserve prefixes with the SDK spawn hook when needed |
| Settings and instructions | Native CLI loading plus `instructionsFile` append | Preserve user, project, and local settings; append the same instructions to the preset |
| Auth and custom homes | Session environment and native authentication | Pass the same environment and `CLAUDE_CONFIG_DIR`; leave sign-in and credential handling with the binary |
| MCP, skills, hooks | Staged MCP config, strict isolation flags, skill directories, permission/hook callbacks | Preserve exclusions, headers, file modes, settings sources, directories, and callback cancellation |
| Concurrent sends | CLI queue/coalescing, command UUID attribution, one result can settle several sends | Keep one streaming-input queue and preserve the same attribution; never equate queueing with expected-turn steering |
| Approvals and questions | `onUserInputRequest`, input edits, elicitation and cancellation | Translate SDK callbacks without auto-approving or losing question answers; reject stale callbacks after close |
| Interrupt and background tasks | Native interrupt, task events and `stop_task`; provider-initiated resume turns | Preserve task ownership, acknowledgements, terminal events, and turns that arrive after a root result |
| Resume and fork | Native resume without inference; optional standalone SDK fork through a message | Keep durable IDs and original session unchanged; do not substitute file checkpoint rewind for conversation revert |
| Content and results | String sends, native image blocks, startup JSON schema, usage/cost/structured result | Preserve content blocks and accounting without converting structured input to prose |
| Process lifecycle | Explicit drain/close, send deadlines, pending-control settlement, staged-file cleanup | Preserve all cleanup and failure contracts, including crashes while callbacks or results are pending |

Current SDK documentation says omitting `settingSources` loads user, project, and
local settings. An explicit list must preserve the caller's intended sources;
`["user", "project"]` deliberately excludes local settings. Skills and filesystem
hooks follow those sources, while managed policy and some global configuration
remain separate inputs.
[Configuration loading](https://code.claude.com/docs/en/agent-sdk/claude-code-features).
Streaming input can coalesce messages sent during tool execution into the same
response, or start another turn if the current one finishes first.
[Streaming-input semantics](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode).

## Why only history uses the SDK

Moving the live transport would replace queue attribution, background resume
turns, callbacks, telemetry and teardown at once, all of which are already
tested. Reading and forking need two SDK functions that Claude Code has no
command for. [Issue #27](https://github.com/treyhuffine/agentex/issues/27)
tracks a full comparison.

- The SDK is an optional peer dependency. Without it, reading and forking answer
  `unsupported`, `probeCapabilities()` says what to install, and chat is unaffected.
- Its history functions read the process environment, so each call runs in a child
  with that conversation's own environment and folder. A host with several accounts
  can't mix them. The child has a deadline and a size limit, and never starts
  Claude or runs the model.
- `getSessionMessages` returns the conversation since the last compaction, and an
  empty list for one it can't find. Agentex reports the first as `complete: false`
  and the second as `not_found`.
- `forkSession` stops after a message (`upToMessageId`), so forking at a turn means
  the last message of that turn.

`pnpm test:real-controls` checks all of this against the installed Claude Code and
SDK (last run with 2.1.354 and 0.3.354), as well as changing the model and effort
on a live session. A full SDK transport has not been compared with this one.

## Authentication boundaries

Using the SDK does not itself establish permission to use an authentication mode.
Anthropic's current guidance directs product developers toward API keys or
supported cloud credentials and prohibits collecting or intermediating claude.ai
tokens. It also distinguishes an end user signing into the unmodified binary
through Anthropic's own flow from a third party offering its own claude.ai login
or routing subscription credentials for users. Deployment terms and agreements
still apply. Agentex introduces neither a sign-in flow nor credential extraction,
token reuse, usage resale, or an entitlement claim.
[Authentication and credential use](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use).

The documentation above was checked on 2026-12-21; upstream SDK and native protocol
behavior can change independently of Agentex.
