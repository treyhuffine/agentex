import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getProvider, UltracodeConfigurationError } from "../../../src/index.js";
import { listClaudeModels } from "../../../src/providers/claude/discovery.js";
import { clearModelCache } from "../../../src/utils/model-cache.js";
import type { ProviderConfig } from "../../../src/types.js";

const command = path.resolve(import.meta.dirname, "../../fixtures/mock-service-tier.mjs");
let dir: string;
let log: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "agentex-ultracode-test-"));
  log = path.join(dir, "wire.jsonl");
  clearModelCache();
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); clearModelCache(); });

const env = (extra: Record<string, string> = {}) => ({
  MOCK_SPEED_PROVIDER: "claude", MOCK_SPEED_LOG: log, MOCK_SPEED_VERSION: "2.1.284 (Claude Code)", ...extra,
});
interface Launch { args: string[]; settings?: Record<string, unknown> }
async function launch(): Promise<Launch> {
  const lines = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Partial<Launch>);
  return lines.find((line) => line.args?.includes("--print")) as Launch;
}
const effortOf = ({ args }: Launch) => args[args.indexOf("--effort") + 1];

/** Both ways a turn starts, since each builds its own argv. */
const TRANSPORTS = {
  async execute(config: ProviderConfig, extra?: Record<string, string>) {
    await getProvider("claude").execute({ cwd: dir, prompt: "hello", env: env(extra), config: { command, ...config } });
  },
  async session(config: ProviderConfig, extra?: Record<string, string>) {
    const session = await getProvider("claude").createSession!({ cwd: dir, env: env(extra), config: { command, ...config } });
    try { await (await session.send("hello")).result; } finally { await session.close(); }
  },
};

for (const [name, run] of Object.entries(TRANSPORTS)) describe(`Ultracode through ${name}`, () => {
  it.each(["low", "high", "max"])("runs on top of %s without changing it", async (effort) => {
    await run({ model: "opus", effort, ultracode: true });
    const started = await launch();
    expect(effortOf(started)).toBe(effort);
    expect(started.settings).toEqual({ ultracode: true });
  });

  it("turns it off explicitly, so native settings can't turn it on", async () => {
    await run({ model: "opus", effort: "high", ultracode: false });
    expect((await launch()).settings).toEqual({ ultracode: false });
  });

  it("inherits native settings when the host doesn't choose", async () => {
    await run({ model: "opus", effort: "high" });
    expect((await launch()).args).not.toContain("--settings");
  });

  it("shares one settings file with Fast and the host's own settings", async () => {
    const extraArgs = ["--settings", JSON.stringify({ permissions: { deny: ["Bash(rm *)"] } })];
    await run({ model: "opus", serviceTier: "fast", ultracode: true, extraArgs });
    const started = await launch();
    expect(started.args.filter((arg) => arg === "--settings")).toHaveLength(1);
    expect(started.settings).toEqual({ permissions: { deny: ["Bash(rm *)"] }, fastMode: true, ultracode: true });
    await expect(stat(started.args[started.args.indexOf("--settings") + 1]!)).rejects.toThrow();
  });

  it.each(["ultra", "ultracode"])("keeps the effort %s meaning xhigh with Ultracode on", async (effort) => {
    await run({ model: "opus", effort });
    expect(effortOf(await launch())).toBe("ultracode");
  });

  it.each(["ultra", "ultracode"])("lets an explicit off win over the effort %s", async (effort) => {
    await run({ model: "opus", effort, ultracode: false });
    const started = await launch();
    expect(effortOf(started)).toBe("xhigh");
    expect(started.settings).toEqual({ ultracode: false });
  });

  it("refuses a CLI that would ignore the switch, before inference", async () => {
    const old = { MOCK_SPEED_VERSION: "2.1.283 (Claude Code)" };
    await expect(run({ model: "opus", ultracode: true }, old)).rejects.toMatchObject({
      name: "UltracodeConfigurationError", code: "unsupported_runtime",
    });
    await expect(readFile(log, "utf8")).rejects.toThrow();
    // Off is always honored: there is nothing for an old CLI to turn on.
    await run({ model: "opus", ultracode: false }, old);
    expect((await launch()).settings).toEqual({ ultracode: false });
  });

  it("trusts a CLI whose version lookup gets stuck", async () => {
    await run({ model: "opus", ultracode: true }, { MOCK_SPEED_STUCK: "--version" });
    expect((await launch()).settings).toEqual({ ultracode: true });
  }, 20_000);

  it("rejects host settings that disagree or can't be read", async () => {
    for (const settings of ['{"ultracode":false}', "missing.json"]) {
      await expect(run({ model: "opus", ultracode: true, extraArgs: ["--settings", settings] }))
        .rejects.toBeInstanceOf(UltracodeConfigurationError);
    }
  });
});

describe("Ultracode discovery", () => {
  const list = (extra?: Record<string, string>) => listClaudeModels({ cwd: dir, config: { command }, env: env(extra) });

  it("reports each model as the CLI answers for it", async () => {
    const models = await list({ MOCK_ULTRACODE: JSON.stringify({ opus: true, sonnet: true, haiku: false, fable: true }) });
    expect(Object.fromEntries(models.map((model) => [model.id, model.supportsUltracode])))
      .toEqual({ opus: true, sonnet: true, haiku: false, fable: true });
    for (const model of models) expect(model.supportedEfforts).not.toContain("ultra");
  });

  it("says nothing when the CLI predates the switch", async () => {
    for (const model of await list()) expect(model).not.toHaveProperty("supportsUltracode");
  });
});
