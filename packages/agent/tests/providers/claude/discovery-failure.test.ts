import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunProcessOptions, RunProcessResult } from "../../../src/utils/process.js";

const cli = vi.hoisted(() => ({ calls: [] as string[], answer: null as ((args: string[]) => Partial<RunProcessResult>) | null }));
vi.mock("../../../src/utils/process.js", async (original) => ({
  ...await original<typeof import("../../../src/utils/process.js")>(),
  runChildProcess: async (options: RunProcessOptions): Promise<RunProcessResult> => {
    cli.calls.push(options.args.join(" "));
    return { exitCode: 0, signal: null, timedOut: false, aborted: false, stdout: "", stderr: "", ...cli.answer!(options.args) };
  },
}));

const { listClaudeEfforts, listClaudeModels } = await import("../../../src/providers/claude/discovery.js");
const options = { cwd: process.cwd(), config: { command: process.execPath }, cacheTtlMs: 0 };
const help = { stdout: "--bare\n  --effort <level>  (low, medium, high, xhigh, max)" };

afterEach(() => { cli.calls = []; cli.answer = null; });

describe("Claude discovery that fails says why", () => {
  it("names a stuck CLI, and doesn't wait on another probe", async () => {
    cli.answer = () => ({ exitCode: null, signal: "SIGTERM", timedOut: true });
    await expect(listClaudeModels(options)).rejects.toThrow("Claude Code discovery failed: `claude --help` didn't finish in 15 seconds");
    expect(cli.calls).toEqual(["--help"]);
  });

  it("names the second probe when only that one gets stuck", async () => {
    cli.answer = (args) => args.includes("--help") ? help : { exitCode: null, timedOut: true };
    await expect(listClaudeModels(options)).rejects.toThrow("`claude --bare -p \"\"` didn't finish in 30 seconds");
  });

  it("carries what a changed CLI said instead", async () => {
    cli.answer = (args) => args.includes("--help") ? help : { exitCode: 1, stderr: "warming up\nError: unknown option '-p'" };
    await expect(listClaudeEfforts(options)).rejects.toThrow("`claude --bare -p \"\"` exited with 1: Error: unknown option '-p'");
  });
});
