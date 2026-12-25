import type { GoalCapability } from "../../types.js";

/**
 * Claude enforces goals natively via a Stop-hook + fast-model sentinel (the
 * `/goal` command). One turn stays open until the judge says met or impossible,
 * and the goal clears itself then.
 *
 * Claude has no pause of its own: agentex clears its goal and keeps the
 * objective, and resuming sets it again.
 *
 * Lives in its own leaf module (not `session.ts`) so `index.ts` can read the
 * static `capabilities.goals` field without pulling the heavy session machinery
 * into the module graph (spec §5.1).
 */
export const claudeGoalCapability: GoalCapability = {
  mechanism: "sentinel",
  enforced: true,
  statuses: ["active", "paused", "met", "blocked", "cleared"],
  clears: "both",
  telemetry: false,
};
