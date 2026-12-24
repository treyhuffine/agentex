import { UNSUPPORTED_CONTROLS, type ControlCapabilities } from "../../control-plane.js";
import type { ConversationCapabilities } from "../../conversations.js";

/** Static upper bound. A session checks its selected binary's own protocol schema. */
export const codexControlCapabilities: ControlCapabilities = {
  ...UNSUPPORTED_CONTROLS, resume: true, revert: true, steering: true,
  // Codex refuses an image by web address, and the whole turn with it.
  imageSources: ["base64", "file"], structuredOutput: "message",
  liveConfiguration: ["model", "effort", "serviceTier", "modeId"],
  restartConfiguration: ["model", "effort", "serviceTier", "modeId", "planMode", "outputSchema"], backgroundProcesses: true,
  terminalStatus: "native", approvalsSurviveRestart: false, steeringInterruptsTools: "provider-defined",
};

export const codexConversationCapabilities: ConversationCapabilities = { read: true, fork: ["latest", "before_turn", "after_turn"] };
