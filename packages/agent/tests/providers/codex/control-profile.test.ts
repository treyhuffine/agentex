import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { codexControlProfile, codexVersion, probeCodexControls } from "../../../src/providers/codex/controls.js";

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
    expect(await probeCodexControls({ bin: "/selected/codex", prefixArgs: ["--profile", "mine"] }, "/tmp", {})).toMatchObject({
      settingsUpdate: false,
      conversations: { read: true, forkLatest: true, forkTurn: true, deferGoalContinuation: false },
      capabilities: {
        revert: true, steering: true, imageSources: ["url", "base64", "file"], structuredOutput: "message",
        backgroundProcesses: true, liveConfiguration: ["model", "effort", "serviceTier", "modeId"],
      },
    });
  });

  it("does not enable experimental terminal controls without both exact schema fields", async () => {
    run.mockImplementation(async options => {
      const dir = options.args[options.args.indexOf("--out") + 1];
      await mkdir(join(dir, "v2"));
      await writeFile(join(dir, "v2", "ThreadBackgroundTerminalsListParams.ts"), "threadId: string");
      return { exitCode: 0, aborted: false, timedOut: false };
    });
    expect((await probeCodexControls({ bin: "codex", prefixArgs: [] }, "/tmp", {}))!.capabilities.backgroundProcesses).toBe(false);
  });

  it.each([{ exitCode: 1 }, { exitCode: 0, timedOut: true }, { exitCode: 0, aborted: true }])("turns off only the optional controls when it can't be read, and asks again: %j", async (result) => {
    run.mockResolvedValue(result);
    const binary = { bin: `/broken/${JSON.stringify(result)}`, prefixArgs: [] };
    const read = () => codexControlProfile(binary, "0.177.3", "/tmp", {});
    expect(await read()).toMatchObject({ conversations: { read: false, forkLatest: false }, capabilities: { revert: false, steering: false, backgroundProcesses: false, imageSources: [], structuredOutput: false } });
    await read();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("reads each version once, and hands out copies", async () => {
    run.mockResolvedValue({ exitCode: 0, aborted: false, timedOut: false });
    const binary = { bin: "/one/codex", prefixArgs: [] };
    const [first, second] = await Promise.all([codexControlProfile(binary, "1.0.0", "/tmp", {}), codexControlProfile(binary, "1.0.0", "/tmp", {})]);
    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    expect(run).toHaveBeenCalledTimes(1);
    await codexControlProfile(binary, "1.1.0", "/tmp", {});
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("takes the version from the running app-server", () => {
    expect(codexVersion({ userAgent: "agentex/0.177.3 (Mac OS 27)" })).toBe("0.177.3");
    expect(codexVersion({ userAgent: "custom transport" })).toBeNull();
    expect(codexVersion({})).toBeNull();
  });
});
