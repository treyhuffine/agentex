import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ControlCapabilities, SessionMessage } from "../../control-plane.js";
import { UNSUPPORTED_CONTROLS } from "../../control-plane.js";
import type { ResolvedBinary } from "../../utils/binary.js";
import { runChildProcess } from "../../utils/process.js";

export function codexMessageInput(message: SessionMessage): Record<string, unknown>[] {
  return message.content.map(part => {
    if (part.type === "text") return { type: "text", text: part.text, text_elements: [] };
    if (part.source.type === "file") return { type: "localImage", path: part.source.path };
    return { type: "image", url: part.source.type === "url" ? part.source.url : `data:${part.source.mediaType};base64,${part.source.data}` };
  });
}

export interface CodexControlProfile { capabilities: ControlCapabilities; settingsUpdate: boolean; deferGoalContinuation?: boolean }

/** Probe the selected binary's own protocol, without creating a thread or reading credentials.
 * Failure disables only these additive controls; ordinary sessions keep working. */
export async function probeCodexControls(binary: ResolvedBinary, cwd: string, env: Record<string, string>, signal?: AbortSignal): Promise<CodexControlProfile> {
  const dir = await mkdtemp(join(tmpdir(), "agentex-codex-controls-"));
  const unavailable: ControlCapabilities = { ...UNSUPPORTED_CONTROLS, terminalStatus: "native", approvalsSurviveRestart: false };
  try {
    const generated = await runChildProcess({ runId: "codex-control-schema", command: binary.bin,
      args: [...binary.prefixArgs, "app-server", "generate-ts", "--experimental", "--out", dir],
      cwd, env, timeoutSec: 5, graceSec: 0.2, signal });
    if (generated.exitCode !== 0 || generated.aborted || generated.timedOut) return { capabilities: unavailable, settingsUpdate: false };
    const requests = await readFile(join(dir, "ClientRequest.ts"), "utf8").catch(() => "");
    const has = (method: string) => new RegExp(`"method"\\s*:\\s*"${method}"`).test(requests);
    const source = async (name: string) => readFile(join(dir, "v2", `${name}.ts`), "utf8").catch(() => "");
    const [fork = "", read = "", turns = "", revert = "", steer = "", steerResponse = "", input = "", start = "", list = "", terminate = "", settings = ""] = await Promise.all([
      "ThreadForkParams", "ThreadReadParams", "ThreadTurnsListParams", "ThreadRevertParams", "TurnSteerParams", "TurnSteerResponse", "UserInput", "TurnStartParams", "ThreadBackgroundTerminalsListParams", "ThreadBackgroundTerminalsTerminateParams", "ThreadSettingsUpdateParams",
    ].map(source));
    const snapshot = has("thread/read") && has("thread/turns/list") && !!read && !!turns && turns.includes("itemsView");
    return { deferGoalContinuation: /\bdeferGoalContinuation\??\s*:/.test(fork), settingsUpdate: has("thread/settings/update") && ["model", "effort", "serviceTier", "collaborationMode"].every(field => settings.includes(`${field}?`)), capabilities: { ...unavailable,
      fork: has("thread/fork") ? [...(fork.includes("excludeTurns") ? ["latest" as const] : []), ...(fork.includes("lastTurnId") ? ["turn" as const] : [])] : [],
      snapshot, revert: snapshot && has("thread/revert") && revert.includes("beforeTurnId") ? ["before_turn"] : [],
      steering: has("turn/steer") && steer.includes("expectedTurnId") && steerResponse.includes("turnId"),
      imageSources: has("turn/start") && input.includes('"image"') && input.includes('"localImage"') ? ["url", "base64", "file"] : [],
      structuredOutput: has("turn/start") && start.includes("outputSchema"),
      liveConfiguration: has("turn/start") ? [...(start.includes("model") ? ["model" as const] : []), ...(start.includes("effort") ? ["effort" as const] : []), ...(start.includes("serviceTier") && has("config/read") && has("model/list") ? ["serviceTier" as const] : []), ...(start.includes("collaborationMode") && has("collaborationMode/list") ? ["modeId" as const] : [])] : [],
      backgroundProcesses: has("thread/backgroundTerminals/list") && has("thread/backgroundTerminals/terminate") && list.includes("threadId") && terminate.includes("processId"),
      steeringInterruptsTools: has("turn/steer") && steer.includes("expectedTurnId") ? "provider-defined" : "unsupported",
    } };
  } catch { return { capabilities: unavailable, settingsUpdate: false }; }
  finally { await rm(dir, { recursive: true, force: true }); }
}
