import { describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { adapterContract } from "./adapter-contract.js";
import type { SessionContext } from "../../src/types.js";

function httpPeer(env: Record<string, string>) {
  const scenario = env.CONTRACT_SCENARIO;
  const pending = new Set<() => void>();
  const input = { id: "input-1", sessionID: "contract-session", permission: "bash", patterns: ["echo contract"], metadata: {}, always: [] };
  let answered = false;
  const client = {
    async request(path: string, init: RequestInit = {}): Promise<Response> {
      if (path === "/session") {
        if (scenario === "startup_hang") return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Startup aborted", "AbortError")), { once: true });
        });
        return Response.json({ id: "contract-session" });
      }
      if (path === "/global/event") return new Response(new ReadableStream({ start(controller) {
        init.signal?.addEventListener("abort", () => { try { controller.close(); } catch {} }, { once: true });
      } }));
      if (path.endsWith("/message") && init.method === "POST") {
        if (scenario === "crash") throw new TypeError("simulated transport failure");
        if (scenario === "slow" || scenario === "hang") {
          await new Promise<void>((interrupted, reject) => {
            pending.add(interrupted);
            init.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted", "AbortError")), { once: true });
          });
          return Response.json({ info: { id: "msg-1", role: "assistant", error: { name: "MessageAbortedError", data: { message: "Aborted" } } }, parts: [] });
        }
        if (scenario === "approval" || scenario === "question") {
          while (!answered) await new Promise(resolveWait => setTimeout(resolveWait, 5));
        }
        return Response.json({ info: { id: "msg-1", role: "assistant", finish: "stop", tokens: { input: 1, output: 1 }, cost: 0 }, parts: [{ type: "text", text: "contract done" }] });
      }
      return Response.json({});
    },
    async json(path: string): Promise<unknown> {
      if (path === "/permission") return scenario === "approval" && !answered ? [input] : [];
      if (path === "/question") return scenario === "question" && !answered ? [{ id: "q-1", sessionID: "contract-session", questions: [{ question: "Choose", header: "Choice", options: [{ label: "yes" }] }] }] : [];
      if (path.includes("/message")) return [];
      return {};
    },
    async ok(path: string): Promise<void> {
      if (path.includes("/permission/") || path.includes("/question/")) answered = true;
      if (path.endsWith("/abort")) for (const finish of pending) finish();
    },
  };
  return { client, generation: 0, release() { for (const finish of pending) finish(); }, retire() {}, isCurrent: () => true };
}

vi.mock("../../src/providers/opencode/server.js", () => ({ acquireOpenCodeServer: async (_bin: string, _args: string[], env: Record<string, string>) => httpPeer(env) }));
vi.mock("../../src/providers/opencode/v2.js", async original => ({ ...(await original<object>()), isOpenCodeV2Binary: async () => false }));

import { getProvider, listProviders } from "../../src/registry.js";
import { UNSUPPORTED_CONTROLS } from "../../src/control-plane.js";
import { providerConversations } from "../../src/conversations.js";
const command = resolve(import.meta.dirname, "../fixtures/control-contract-harness.mjs");
const sessions = ["claude", "codex", "gemini", "copilot", "pi", "cursor", "opencode", "antigravity"];
for (const name of sessions) {
  const provider = getProvider(name);
  adapterContract({
    name,
    open: (scenario, context: SessionContext = {}) => provider.createSession!({
      ...context,
      env: { ...context.env, CONTRACT_PROVIDER: name, CONTRACT_SCENARIO: scenario },
      config: { command, graceSec: 0.1, ...context.config },
    }),
    approvals: ["claude", "codex", "gemini", "copilot", "opencode"].includes(name),
    questions: ["claude", "codex", "opencode"].includes(name),
    startupHandshake: name === "codex" || name === "gemini" || name === "copilot" || name === "opencode",
  });
}

describe("registry-wide control contract", () => {
  it("covers every registered provider, including sessionless providers", () => {
    expect(listProviders().sort()).toEqual([...sessions, "process", "openclaw"].sort());
    for (const name of listProviders()) {
      const provider = getProvider(name);
      const { controlPlane, conversations } = provider.capabilities;
      expect(controlPlane, name).toBeDefined();
      // The older top-level flags say the same thing.
      expect({ resume: provider.capabilities.resume ?? false, stopTask: provider.capabilities.stopTask }, name)
        .toEqual({ resume: controlPlane!.resume, stopTask: controlPlane!.stopTask });
      expect(Boolean(provider.conversations), name).toBe(Boolean(conversations));
      if (!sessions.includes(name)) {
        expect(provider.capabilities.sessions).toBe(false);
        expect(provider.createSession).toBeUndefined();
        expect(provider.capabilities.controlPlane).toEqual(UNSUPPORTED_CONTROLS);
      }
    }
  });
  it("answers unsupported for providers that keep no conversations", async () => {
    const without = listProviders().filter((name) => !getProvider(name).conversations);
    expect(without.sort()).toEqual(["antigravity", "copilot", "cursor", "gemini", "openclaw", "process"]);
    for (const name of without) {
      expect(await providerConversations(getProvider(name)).read("id"), name).toMatchObject({ status: "unsupported" });
      expect(await providerConversations(getProvider(name)).fork("id", { kind: "latest" }), name).toMatchObject({ status: "unsupported" });
    }
  });

  it("refuses an output schema up front wherever nothing would honor it", async () => {
    const outputSchema = { type: "object" };
    const without = listProviders().filter((name) => !getProvider(name).capabilities.controlPlane!.structuredOutput);
    expect(without.sort()).toEqual(["copilot", "cursor", "gemini", "openclaw", "pi", "process"]);
    for (const name of [...without, "opencode"]) {
      const provider = getProvider(name);
      expect(await provider.execute({ prompt: "x", config: { command, outputSchema } }), name)
        .toMatchObject({ status: "failed", errorCode: "unsupported_configuration", errorMessage: expect.stringContaining("output schemas") });
      if (provider.createSession && name !== "opencode") await expect(provider.createSession({ config: { command, outputSchema } }), name).rejects.toThrow("output schemas");
    }
  });
});
