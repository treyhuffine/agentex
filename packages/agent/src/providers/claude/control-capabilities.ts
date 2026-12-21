import type { ControlCapabilities } from "../../control-plane.js";

/** Static upper bound. History operations additionally require the optional Agent SDK. */
export const claudeControlCapabilities: ControlCapabilities = {
  resume: true,
  fork: ["latest", "message"],
  snapshot: true,
  revert: [],
  steering: false,
  imageSources: ["base64", "url"],
  structuredOutput: true,
  liveConfiguration: ["model", "effort"],
  backgroundProcesses: false,
  stopTask: true,
  terminalStatus: "native",
  approvalsSurviveRestart: false,
  steeringInterruptsTools: "unsupported",
};
