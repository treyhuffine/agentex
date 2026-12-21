import { UNSUPPORTED_CONTROLS, type ControlCapabilities } from "../../control-plane.js";

export const PI_CONTROLS: ControlCapabilities = { ...UNSUPPORTED_CONTROLS, resume: true, fork: ["before_message"], snapshot: true, imageSources: ["base64"], liveConfiguration: ["model", "thinking"], terminalStatus: "native", approvalsSurviveRestart: false };
