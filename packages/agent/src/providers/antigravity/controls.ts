import { UNSUPPORTED_CONTROLS, type ControlCapabilities } from "../../control-plane.js";

export const AGY_CONTROLS: ControlCapabilities = { ...UNSUPPORTED_CONTROLS, resume: true, structuredOutput: true, terminalStatus: "native", approvalsSurviveRestart: false };
