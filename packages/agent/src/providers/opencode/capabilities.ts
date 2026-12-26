import { UNSUPPORTED_CONTROLS, type ControlCapabilities } from "../../control-plane.js";
import type { ConversationCapabilities } from "../../conversations.js";

/** Everything some OpenCode version supports. A live session narrows this to its own server. */
export const openCodeControlCapabilities: ControlCapabilities = {
  ...UNSUPPORTED_CONTROLS,
  resume: true,
  revert: true,
  revertMayStopBackgroundTasks: true,
  imageSources: ["base64", "file"],
  structuredOutput: "message",
  liveConfiguration: ["model", "effort", "modeId"],
  restartConfiguration: ["model", "effort", "modeId", "planMode", "outputSchema"],
  stopTask: true,
  terminalStatus: "native",
  approvalsSurviveRestart: false,
};

export const openCodeConversationCapabilities: ConversationCapabilities = { read: true, fork: ["latest", "before_turn", "after_turn"] };
