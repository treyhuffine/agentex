import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { probeCodexControls } from "../../../src/providers/codex/controls.js";

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("../../../src/utils/process.js", () => ({ runChildProcess: run }));

beforeEach(() => { run.mockReset(); });
describe("Codex control protocol profile", () => {
  it("requires the selected binary's generated fields for each operation", async () => {
    run.mockImplementation(async (options) => {
      expect(options.command).toBe("/selected/codex");
      expect(options.args).toContain("--experimental");
      const dir = options.args[options.args.indexOf("--out") + 1];
      await mkdir(join(dir, "v2"));
      await writeFile(join(dir, "ClientRequest.ts"), ["thread/fork", "thread/read", "thread/turns/list", "thread/revert", "turn/steer", "turn/start", "thread/backgroundTerminals/list", "thread/backgroundTerminals/terminate", "config/read", "model/list", "collaborationMode/list"].map(method => `{"method": "${method}"}`).join(" | "));
      const schemas = {
        ThreadForkParams: "threadId: string, lastTurnId?: string, excludeTurns?: boolean",
        ThreadReadParams: "threadId: string",
        ThreadTurnsListParams: "itemsView?: TurnItemsView",
        ThreadRevertParams: "beforeTurnId: string",
        TurnSteerParams: "expectedTurnId: string",
        TurnSteerResponse: "turnId: string",
        UserInput: 'type: "image" | "localImage"',
        TurnStartParams: "outputSchema?: unknown, model?: string, effort?: string, serviceTier?: string, collaborationMode?: unknown",
        ThreadBackgroundTerminalsListParams: "threadId: string",
        ThreadBackgroundTerminalsTerminateParams: "processId: string",
      };
      await Promise.all(Object.entries(schemas).map(([name, schema]) => writeFile(join(dir, "v2", `${name}.ts`), schema)));
      return { exitCode: 0, aborted: false, timedOut: false };
    });
    expect((await probeCodexControls({ bin: "/selected/codex", prefixArgs: ["--profile", "mine"] }, "/tmp", {})).capabilities).toMatchObject({
      fork: ["latest", "turn"], snapshot: true, revert: ["before_turn"], steering: true,
      imageSources: ["url", "base64", "file"], structuredOutput: true,
      backgroundProcesses: true, liveConfiguration: ["model", "effort", "serviceTier", "modeId"],
    });
  });

  it("does not enable experimental terminal controls without both exact schema fields", async () => {
    run.mockImplementation(async options => {
      const dir = options.args[options.args.indexOf("--out") + 1];
      await mkdir(join(dir, "v2"));
      await writeFile(join(dir, "v2", "ThreadBackgroundTerminalsListParams.ts"), "threadId: string");
      return { exitCode: 0, aborted: false, timedOut: false };
    });
    expect((await probeCodexControls({ bin: "codex", prefixArgs: [] }, "/tmp", {})).capabilities.backgroundProcesses).toBe(false);
  });

  it.each([{ exitCode: 1 }, { exitCode: 0, timedOut: true }, { exitCode: 0, aborted: true }])("leaves ordinary sessions usable if schema generation fails: %j", async result => {
    run.mockResolvedValue(result);
    const profile = await probeCodexControls({ bin: "codex", prefixArgs: [] }, "/tmp", {});
    expect(profile.capabilities).toMatchObject({ fork: [], snapshot: false, revert: [], steering: false, backgroundProcesses: false, imageSources: [] });
  });
});
