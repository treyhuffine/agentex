/**
 * Reasoning-effort vocabulary for Claude Code.
 *
 * Ultracode is not on this scale. Since Claude Code 2.1.284 it is a separate
 * switch that runs on top of whichever effort the session uses, so hosts set
 * `ProviderConfig.ultracode` and agentex passes it as a setting (see
 * `settings.ts`). `--effort ultracode` still works, but it always means
 * `xhigh` with the switch on, which is below `max`.
 */

/** Effort ids `claude --effort` accepts, weakest to strongest. */
export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/** The flag's shorthand for `xhigh` with Ultracode on. Not an effort level. */
export const CLAUDE_ULTRACODE_FLAG = "ultracode";

/**
 * The token to pass to `--effort` for an effort id.
 *
 * `ultra` is what agentex called Ultracode while it was on the effort scale.
 * Hosts still have it saved, and `claude --effort ultra` does not fail: it
 * warns on stderr and runs at the session default. So it keeps its old
 * meaning, `xhigh` with Ultracode on, the same as the flag's own shorthand.
 * The flag wins over the setting, so with an explicit `config.ultracode` only
 * the effort half of either is sent.
 */
export function claudeEffortFlagValue(effort: string, ultracode?: boolean): string {
  if (effort !== "ultra" && effort !== CLAUDE_ULTRACODE_FLAG) return effort;
  return ultracode === undefined ? CLAUDE_ULTRACODE_FLAG : "xhigh";
}
