import { UNSUPPORTED_CONTROLS, type ControlCapabilities } from "../../control-plane.js";
import type { ConversationCapabilities } from "../../conversations.js";

/**
 * Pi has commands to change the model and thinking level of a running session,
 * but each one also becomes the person's default for every later Pi session.
 * restartSession() makes the same change to this conversation alone.
 *
 * Its steer command names no turn, so a message that just misses one would wait
 * for the next.
 */
export const piControlCapabilities: ControlCapabilities = {
  ...UNSUPPORTED_CONTROLS,
  resume: true,
  imageSources: ["base64"],
  restartConfiguration: ["model", "thinking"],
  // Pi says when a turn ends, not how.
  terminalStatus: "inferred",
  approvalsSurviveRestart: false,
};

export const piConversationCapabilities: ConversationCapabilities = { read: true, fork: ["latest", "before_turn", "after_turn"] };
