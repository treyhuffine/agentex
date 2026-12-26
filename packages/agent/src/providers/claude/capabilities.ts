import { UNSUPPORTED_CONTROLS, type ControlCapabilities } from "../../control-plane.js";
import type { ConversationCapabilities } from "../../conversations.js";

export const claudeControlCapabilities: ControlCapabilities = {
  ...UNSUPPORTED_CONTROLS, resume: true, imageSources: ["base64", "url"], structuredOutput: "session",
  liveConfiguration: ["model", "effort"], restartConfiguration: ["model", "effort", "serviceTier", "planMode", "outputSchema"], stopTask: true, terminalStatus: "native", approvalsSurviveRestart: false,
};

/** Both need the optional @anthropic-ai/claude-agent-sdk package. */
export const claudeConversationCapabilities: ConversationCapabilities = { read: true, fork: ["latest", "before_turn", "after_turn"] };
