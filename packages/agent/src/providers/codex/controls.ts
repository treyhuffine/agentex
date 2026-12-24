import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlFailure, nativeRefusal, UNSUPPORTED_CONTROLS, type ControlCapabilities } from "../../control-plane.js";
import type { SessionMessage } from "../../messages.js";
import type { ResolvedBinary } from "../../utils/binary.js";
import { runChildProcess } from "../../utils/process.js";

export function codexMessageInput(message: SessionMessage): Record<string, unknown>[] {
  return message.content.map(part => {
    if (part.type === "text") return { type: "text", text: part.text, text_elements: [] };
    if (part.source.type === "file") return { type: "localImage", path: part.source.path };
    return { type: "image", url: part.source.type === "url" ? part.source.url : `data:${part.source.mediaType};base64,${part.source.data}` };
  });
}

/** App-server answers almost every refusal with -32600, so the wording is what tells them apart. */
export function codexRefusal(message: string, code?: number): Error {
  const rejected = (kind: "not_found" | "invalid_boundary" | "stale_turn" | "busy") => new ControlFailure({ status: "rejected", code: kind, reason: message });
  if (code === -32601 || /unknown variant|method not found|requires experimentalApi/i.test(message)) return new ControlFailure({ status: "unsupported", reason: "This Codex version does not support that operation" });
  if (/thread not (?:loaded|found)|no rollout found|invalid thread id/i.test(message)) return rejected("not_found");
  if (/turn not found/i.test(message)) return rejected("invalid_boundary");
  if (/in-progress turn/i.test(message)) return rejected("busy");
  if (/no active turn|expected.*turn|turn.*mismatch|turn.*not.*active/i.test(message)) return rejected("stale_turn");
  // An internal error can come after part of the work, unlike an invalid request.
  return code === -32603 ? new Error(message) : nativeRefusal(message);
}

/** What the selected binary's own protocol schema proves it can do. */
export interface CodexControlProfile {
  capabilities: ControlCapabilities;
  settingsUpdate: boolean;
  conversations: { read: boolean; forkLatest: boolean; forkTurn: boolean; deferGoalContinuation: boolean };
}

const unavailableProfile = (): CodexControlProfile => ({
  capabilities: { ...UNSUPPORTED_CONTROLS, terminalStatus: "native", approvalsSurviveRestart: false },
  settingsUpdate: false,
  conversations: { read: false, forkLatest: false, forkTurn: false, deferGoalContinuation: false },
});

const profiles = new Map<string, Promise<CodexControlProfile | null>>();

/**
 * The profile for one Codex version, read once per process. `version` comes from
 * the running app-server, so an updated binary is read again. A failed read is
 * not kept, and turns off only these controls.
 */
export async function codexControlProfile(binary: ResolvedBinary, version: string, cwd: string, env: Record<string, string>): Promise<CodexControlProfile> {
  const key = JSON.stringify([binary.bin, binary.prefixArgs, version]);
  let profile = profiles.get(key);
  if (!profile) {
    profile = probeCodexControls(binary, cwd, env);
    profiles.set(key, profile);
    void profile.then((found) => { if (!found) profiles.delete(key); });
  }
  return structuredClone(await profile) ?? unavailableProfile();
}

/** The app-server version, or null for a transport that isn't a Codex binary. */
export function codexVersion(initialized: Record<string, unknown>): string | null {
  return typeof initialized["userAgent"] === "string" ? initialized["userAgent"].match(/\d+\.\d+\.\d+\S*/)?.[0] ?? null : null;
}

/** Ask the binary for its protocol, without creating a thread or reading credentials. Null when it can't say. */
export async function probeCodexControls(binary: ResolvedBinary, cwd: string, env: Record<string, string>): Promise<CodexControlProfile | null> {
  let dir: string | null = null;
  try {
    dir = await mkdtemp(join(tmpdir(), "agentex-codex-controls-"));
    const generated = await runChildProcess({ runId: "codex-control-schema", command: binary.bin,
      args: [...binary.prefixArgs, "app-server", "generate-ts", "--experimental", "--out", dir],
      cwd, env, timeoutSec: 5, graceSec: 0.2 });
    if (generated.exitCode !== 0 || generated.aborted || generated.timedOut) return null;
    const requests = await readFile(join(dir, "ClientRequest.ts"), "utf8").catch(() => "");
    const has = (method: string) => new RegExp(`"method"\\s*:\\s*"${method}"`).test(requests);
    const source = async (name: string) => readFile(join(dir!, "v2", `${name}.ts`), "utf8").catch(() => "");
    const [fork = "", read = "", turns = "", revert = "", steer = "", steerResponse = "", input = "", start = "", list = "", terminate = "", settings = ""] = await Promise.all([
      "ThreadForkParams", "ThreadReadParams", "ThreadTurnsListParams", "ThreadRevertParams", "TurnSteerParams", "TurnSteerResponse", "UserInput", "TurnStartParams", "ThreadBackgroundTerminalsListParams", "ThreadBackgroundTerminalsTerminateParams", "ThreadSettingsUpdateParams",
    ].map(source));
    const reads = has("thread/read") && has("thread/turns/list") && !!read && turns.includes("itemsView");
    const forks = has("thread/fork") && fork.includes("excludeTurns");
    const steers = has("turn/steer") && steer.includes("expectedTurnId") && steerResponse.includes("turnId");
    const unavailable = unavailableProfile();
    return {
      settingsUpdate: has("thread/settings/update") && ["model", "effort", "serviceTier", "collaborationMode"].every(field => settings.includes(`${field}?`)),
      conversations: { read: reads, forkLatest: forks, forkTurn: forks && reads && fork.includes("lastTurnId"), deferGoalContinuation: /\bdeferGoalContinuation\??\s*:/.test(fork) },
      capabilities: { ...unavailable.capabilities,
        revert: reads && has("thread/revert") && revert.includes("beforeTurnId"),
        steering: steers,
        imageSources: has("turn/start") && input.includes('"image"') && input.includes('"localImage"') ? ["url", "base64", "file"] : [],
        structuredOutput: has("turn/start") && start.includes("outputSchema") ? "message" : false,
        liveConfiguration: has("turn/start") ? [...(start.includes("model") ? ["model" as const] : []), ...(start.includes("effort") ? ["effort" as const] : []), ...(start.includes("serviceTier") && has("config/read") && has("model/list") ? ["serviceTier" as const] : []), ...(start.includes("collaborationMode") && has("collaborationMode/list") ? ["modeId" as const] : [])] : [],
        backgroundProcesses: has("thread/backgroundTerminals/list") && has("thread/backgroundTerminals/terminate") && list.includes("threadId") && terminate.includes("processId"),
        steeringInterruptsTools: steers ? "provider-defined" : "unsupported",
      },
    };
  } catch { return null; }
  finally { if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined); }
}
