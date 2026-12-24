import { UNSUPPORTED_CONTROLS, type ControlCapabilities } from "../../control-plane.js";

export const agyControlCapabilities: ControlCapabilities = {
  ...UNSUPPORTED_CONTROLS,
  resume: true,
  structuredOutput: "session",
  restartConfiguration: ["model", "effort", "modeId", "planMode", "outputSchema"],
  terminalStatus: "native",
  approvalsSurviveRestart: false,
};
