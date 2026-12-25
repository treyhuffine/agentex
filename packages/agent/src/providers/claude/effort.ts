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

/**
 * The same choice as live settings, or null for a level Claude doesn't have.
 * A new `effortLevel` on its own switches Ultracode off, so the switch goes
 * with it and stays as the session was started. Without `config.ultracode`,
 * the old `ultra` and the flag's shorthand are `xhigh` with Ultracode on, and
 * any other level leaves it.
 */
export function claudeEffortSettings(effort: string, ultracode?: boolean): { effortLevel: string; ultracode: boolean } | null {
  if (effort === "ultra" || effort === CLAUDE_ULTRACODE_FLAG) return { effortLevel: "xhigh", ultracode: ultracode ?? true };
  return (CLAUDE_EFFORTS as readonly string[]).includes(effort) ? { effortLevel: effort, ultracode: ultracode ?? false } : null;
}
