import { UNSUPPORTED_CONTROLS, type ControlCapabilities } from "../../control-plane.js";

/** Everything an ACP agent can offer. A live session narrows this to what its agent advertised. */
export const acpControlCapabilities: ControlCapabilities = {
  ...UNSUPPORTED_CONTROLS,
  resume: true,
  imageSources: ["base64"],
  liveConfiguration: ["modeId", "model", "thinking"],
  // The one setting a conversation reopens with. The others change live.
  restartConfiguration: ["modeId"],
  terminalStatus: "native",
  approvalsSurviveRestart: false,
};
