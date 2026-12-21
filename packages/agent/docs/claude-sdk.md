# Claude provider and the official Agent SDK

Agentex retains one `claude` provider. Its live transport continues to drive the
selected, unmodified Claude Code binary over stream-json. The optional official
`@anthropic-ai/claude-agent-sdk` supplies standalone `forkSession` and
`getSessionMessages` operations inside a bounded worker. This adds native history
operations without replacing the existing send, approval, lifecycle, and cleanup
implementation.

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

## Choice in this change

A full live transport migration would replace already-tested queue attribution,
background resume handling, callbacks, telemetry, and teardown simultaneously.
This change needs only two SDK-only history functions. The smaller integration
keeps those established contracts while gaining the official native history
implementation. The SDK remains an optional peer; missing exports or a failed
probe remove the corresponding runtime capabilities. Workers use per-session
environment and cwd, have a deadline and output cap, and do not launch the SDK's
bundled binary or run inference.

Snapshots contain the SDK's active conversation chain, including system records.
No `limit` or `offset` is supplied. An empty SDK result is reported as unavailable
because that API also returns an empty array for a missing session. Fork uses
`upToMessageId` inclusively; the SDK owns validation and native history format.
Claude conversation revert and correlated expected-turn steering remain explicitly
unsupported by this transport.
Native model changes report `mode: "live"`; effort changes report
`mode: "next_turn"`. A runtime that rejects an unknown setter loses that setter
from its session capability report.

Verified locally without inference: installed Claude Code 2.1.353 acknowledged
`set_model` and `apply_flag_settings` over stream-json. Worker tests cover history
readback, message-boundary fork, source preservation, per-session environment,
symlink cwd, hangs, crashes, and cleanup. A complete SDK/live-transport equivalence
test has not been run or claimed.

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
