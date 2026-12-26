import { UNSUPPORTED_CONTROLS, type ControlCapabilities } from "../../control-plane.js";

export const cursorControlCapabilities: ControlCapabilities = { ...UNSUPPORTED_CONTROLS, resume: true, restartConfiguration: ["model", "modeId", "planMode"] };
