import { describe, expect, it } from "vitest";
import path from "node:path";
import { createAntigravitySession } from "../../../src/providers/antigravity/session.js";
import { executeAntigravityProvider } from "../../../src/providers/antigravity/execute.js";
import { buildAgyArgs } from "../../../src/providers/antigravity/runtime.js";
const MOCK = path.resolve(import.meta.dirname, "../../fixtures/mock-agy.sh");
const outputSchema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };

describe("Antigravity native structured output", () => {
  it("passes the native startup schema flag", () => {
    expect(buildAgyArgs({ outputSchema }, { resumeId: null, model: null })).toContain(JSON.stringify(outputSchema));
    expect(buildAgyArgs({ outputSchema }, { resumeId: null, model: null })).toContain("--json-schema");
  });

  it("preserves native structured output and rejects a schema change", async () => {
    const session = await createAntigravitySession({ config: { command: MOCK, outputSchema }, env: { MOCK_AGY_STRUCTURED_OUTPUT: JSON.stringify({ answer: "native" }) } });
    try {
      expect(session.controls!.capabilities.structuredOutput).toBe(true);
      expect((await session.controls!.sendMessage({ content: [{ type: "text", text: "answer" }], outputSchema: { type: "array" } })).status).toBe("unsupported");
      const sent = await session.controls!.sendMessage({ content: [{ type: "text", text: "answer" }], outputSchema });
      expect(sent.status).toBe("ok");
      if (sent.status === "ok") expect((await sent.value.result).structuredOutput).toEqual({ answer: "native" });
    } finally { await session.close(); }
  });

  it("preserves native structured output for one-shot callers", async () => {
    const result = await executeAntigravityProvider({ prompt: "answer", config: { command: MOCK, outputSchema }, env: { MOCK_AGY_STRUCTURED_OUTPUT: JSON.stringify({ answer: "native" }) } });
    expect(result.structuredOutput).toEqual({ answer: "native" });
  });

  it("refuses a schema when selected native help lacks the flag", async () => {
    await expect(createAntigravitySession({ config: { command: MOCK, outputSchema }, env: { MOCK_AGY_HELP: "old" } })).rejects.toThrow(/json-schema/);
  });
});
