import { describe, expect, it, vi } from "vitest";
import path from "node:path";
import { acpProvider } from "../../../src/providers/acp/index.js";
import type { AgentSession, SessionContext } from "../../../src/types.js";

const MOCK = path.resolve(import.meta.dirname, "../../fixtures/mock-acp-agent.mjs");
const provider = acpProvider({ id: "control-acp", command: [process.execPath, MOCK] });
const image = { type: "image" as const, source: { type: "base64" as const, mediaType: "image/png", data: "AAAA" } };

async function withSession(env: Record<string, string>, run: (session: AgentSession) => Promise<void>, from = provider, context: SessionContext = {}) {
  const session = await from.createSession!({ ...context, env });
  try { await run(session); } finally { await session.close(); }
}

describe("ACP live controls", () => {
  it("offers only what the agent says it has", () => withSession({}, async (session) => {
    expect(session.controls!.capabilities).toMatchObject({ imageSources: [], liveConfiguration: ["modeId"], steering: false, resume: true });
    await expect(session.send({ content: [image] })).rejects.toMatchObject({ code: "unsupported_message" });
    expect(await session.controls!.reconfigure({ model: "model-b" })).toMatchObject({ status: "unsupported" });
    expect(await session.controls!.reconfigure({ modeId: "missing" })).toMatchObject({ status: "rejected", code: "invalid_input" });
    expect(await session.controls!.reconfigure({ modeId: "plan" })).toEqual({ status: "ok", value: { mode: "live", applied: { modeId: "plan" } } });
    expect((await (await session.send("hello")).result).summary).toContain("mode=plan");
  }));

  it("sends images and changes settings by the agent's own ids", () => withSession({ MOCK_ACP_CONTROLS: "1" }, async (session) => {
    expect(session.controls!.capabilities).toMatchObject({ imageSources: ["base64"], liveConfiguration: ["modeId", "model", "thinking"] });
    expect(await session.controls!.reconfigure({ model: "model-b", thinking: "high" })).toEqual({ status: "ok", value: { mode: "live", applied: { model: "model-b", thinking: "high" } } });
    expect((await (await session.send({ content: [{ type: "text", text: "look" }, image] })).result).summary).toContain("images=1");
  }));

  it("checks every value before changing any", () => withSession({ MOCK_ACP_CONTROLS: "1" }, async (session) => {
    expect(await session.controls!.reconfigure({ model: "model-b", thinking: "enormous" })).toMatchObject({ status: "rejected", code: "invalid_input", reason: expect.stringContaining("enormous") });
    expect(session.controls!.configuration).toEqual({});
  }));

  it("reports what the agent settled on", () => withSession({ MOCK_ACP_CONTROLS: "1", MOCK_ACP_SETTLE: "native-thinking" }, async (session) => {
    expect(await session.controls!.reconfigure({ thinking: "high" })).toMatchObject({ status: "ok", value: { applied: { thinking: "low" } } });
    expect(session.controls!.configuration).toEqual({ thinking: "low" });
  }));

  it("tells a refused change from one that half went in", () => withSession({ MOCK_ACP_CONTROLS: "1", MOCK_ACP_REFUSE: "native-thinking" }, async (session) => {
    expect(await session.controls!.reconfigure({ thinking: "high" })).toEqual({ status: "failed", code: "native_error", reason: "Not on this plan", mayHaveApplied: false });
    expect(await session.controls!.reconfigure({ model: "model-b", thinking: "high" })).toMatchObject({ status: "failed", mayHaveApplied: true });
  }));

  it("translates a mode the same way it does at startup", () => withSession({}, async (session) => {
    expect(await session.controls!.reconfigure({ modeId: "read-only" })).toEqual({ status: "ok", value: { mode: "live", applied: { modeId: "read-only" } } });
    expect((await (await session.send("hello")).result).summary).toContain("mode=plan");
  }, acpProvider({ id: "quirky-acp", command: [process.execPath, MOCK], transformers: { modeId: (mode) => mode === "read-only" ? "plan" : mode } })));

  it("aborts a hung startup and settles a crashed native prompt", async () => {
    const abort = new AbortController();
    const startup = provider.createSession!({ env: { MOCK_ACP_HANG_INITIALIZE: "1" }, signal: abort.signal });
    setTimeout(() => abort.abort(), 100);
    await expect(startup).rejects.toThrow(/closed/i);
    await withSession({ MOCK_ACP_CRASH_PROMPT: "1" }, async (session) => {
      expect((await (await session.send("hello")).result).status).toBe("failed");
      await vi.waitFor(() => expect(session.state).toBe("closed"));
    });
  });
});
