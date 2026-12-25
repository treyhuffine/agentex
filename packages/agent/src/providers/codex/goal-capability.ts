import type { GoalCapability } from "../../types.js";

/**
 * Codex carries goals as durable thread state mutated by model tools
 * (create_goal/update_goal/get_goal). The model decides when it is done; no
 * turn-end gate. While the goal is active Codex starts the next turn itself,
 * reported as `turn_start` with `trigger: "resume"`. An installed version with
 * goals turned off refuses the native goal, and the emulation engine takes over.
 *
 * Lives in its own leaf module (not `session.ts`) so `index.ts` can read the
 * static `capabilities.goals` field without pulling the heavy session machinery
 * into the module graph (spec §5.1).
 */
export const codexGoalCapability: GoalCapability = {
  mechanism: "model-tools",
  enforced: false,
  statuses: ["active", "paused", "met", "blocked", "cleared"],
  clears: "manual",
  telemetry: true,
};
