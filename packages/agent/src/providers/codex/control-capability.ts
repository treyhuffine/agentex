import { UNSUPPORTED_CONTROLS, type ControlCapabilities } from "../../control-plane.js";

/** Static upper bound. A session checks its selected native binary's protocol schema. */
export const codexControlCapabilities: ControlCapabilities = {
  ...UNSUPPORTED_CONTROLS, resume: true, fork: ["latest", "turn"], snapshot: true, revert: ["before_turn"],
  steering: true, imageSources: ["url", "base64", "file"], structuredOutput: true,
  liveConfiguration: ["model", "effort", "serviceTier", "modeId"], backgroundProcesses: true,
  terminalStatus: "native", approvalsSurviveRestart: false, steeringInterruptsTools: "provider-defined",
};
