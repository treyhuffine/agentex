import { UNSUPPORTED_CONTROLS, type ControlCapabilities } from "../../control-plane.js";

/** Upper bound; runtime image/config support is negotiated, absent means unsupported. */
export const ACP_CONTROLS: ControlCapabilities = { ...UNSUPPORTED_CONTROLS, resume: true, imageSources: ["base64"], liveConfiguration: ["modeId", "model", "thinking"], terminalStatus: "native", approvalsSurviveRestart: false };
