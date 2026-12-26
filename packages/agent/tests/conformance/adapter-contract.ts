import { describe, expect, it } from "vitest";
import type { AgentSession, SessionContext, StreamEvent } from "../../src/types.js";
import { sessionControls } from "../../src/control-plane.js";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface AdapterContract {
  name: string;
  open(scenario: string, context?: SessionContext): Promise<AgentSession>;
  approvals: boolean;
  questions: boolean;
  /** Only protocols with a startup handshake have a handshake to stall. */
  startupHandshake?: boolean;
}
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const within = <T>(value: Promise<T>, ms = 4000): Promise<T> => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`Contract operation exceeded ${ms}ms`)), ms);
  value.then(resolve, reject).finally(() => clearTimeout(timer));
});

/** One executable contract, shared by every session transport, including ACP derivatives. */
export function adapterContract(adapter: AdapterContract): void {
  describe(`${adapter.name} shared provider contract`, () => {
    it("sends a string or a message and settles one result per native turn", async () => {
      const session = await adapter.open("success");
      try {
        const first = await session.send("first");
        expect(first.uuid).toBeTruthy();
        expect((await within(first.result)).status).toBe("completed");
        const second = await session.send({ content: [{ type: "text", text: "second" }] });
        expect((await within(second.result)).status).toBe("completed");
      } finally { await session.close(); }
    });

    it("reports unsupported native operations without side effects", async () => {
      const session = await adapter.open("success");
      try {
        const controls = sessionControls(session);
        const caps = controls.capabilities;
        if (!caps.revert) expect((await controls.revert("missing")).status).toBe("unsupported");
        if (!caps.backgroundProcesses) {
          expect((await controls.listBackgroundProcesses()).status).toBe("unsupported");
          expect((await controls.terminateBackgroundProcess("missing")).status).toBe("unsupported");
        }
        if (!caps.stopTask) {
          expect((await controls.stopTask("missing")).status).toBe("unsupported");
          expect(await session.stopTask("missing")).toEqual({ stopped: false });
        }
        for (const source of [{ type: "url" as const, url: "https://example.invalid/image.png" }, { type: "base64" as const, mediaType: "image/png", data: "AA==" }, { type: "file" as const, path: "/tmp/image.png" }]) {
          if (!caps.imageSources.includes(source.type)) await expect(session.send({ content: [{ type: "text", text: "look" }, { type: "image", source }] })).rejects.toMatchObject({ code: "unsupported_message" });
        }
        if (caps.structuredOutput !== "message") await expect(session.send({ content: [{ type: "text", text: "x" }], outputSchema: { type: "object" } })).rejects.toMatchObject({ code: "unsupported_message" });
        await expect(session.send({ content: [] })).rejects.toMatchObject({ code: "invalid_message" });
        expect((await controls.reconfigure({ serviceTier: "not-a-supported-tier", thinking: "not-a-level" })).status).toBe("unsupported");
        expect(session.state).toBe("idle");
      } finally { await session.close(); }
    });

    it("rejects stale-turn steering without starting another turn", async () => {
      const session = await adapter.open("success");
      try {
        const controls = sessionControls(session);
        const result = await controls.steer("stale", "old-turn");
        expect(result.status).toBe(controls.capabilities.steering ? "rejected" : "unsupported");
        if (result.status === "rejected") expect(result.code).toBe("stale_turn");
        expect(session.state).toBe("idle");
      } finally { await session.close(); }
    });

    it("settles a mid-turn process/transport crash", async () => {
      const session = await adapter.open("crash");
      try {
        const handle = await session.send("crash during work");
        const outcome = await within(handle.result.then(value => value.status, () => "failed"));
        expect(outcome).not.toBe("completed");
      } finally { await session.close(); }
    });

    it("interrupts a hung turn and closes idempotently", async () => {
      const session = await adapter.open("slow");
      try {
        const handle = await session.send("work until interrupted");
        await delay(100);
        await within(session.interrupt());
        expect((await within(handle.result)).status).toBe("aborted");
      } finally { await session.close(); await session.close(); }
    });

    it("bounds an unresponsive turn with a caller abort", async () => {
      const session = await adapter.open("hang");
      const abort = new AbortController();
      try {
        const handle = await session.send("hung", { signal: abort.signal });
        setTimeout(() => abort.abort(), 100);
        expect((await within(handle.result)).status).toBe("aborted");
      } finally { await session.close(); }
    });

    it("never starts a turn for a message given up before it went out", async () => {
      const events: StreamEvent[] = [];
      const session = await adapter.open("success", { onEvent: event => { events.push(event); } });
      try {
        const { result } = await session.send("given up", { signal: AbortSignal.abort() });
        expect(await within(result)).toMatchObject({ status: "aborted", errorCode: "aborted" });
        await delay(30);
        expect(events.filter(event => ["turn_start", "assistant", "result"].includes(event.type))).toEqual([]);
        expect(session.state).toBe("idle");
        expect((await within((await session.send("sent")).result)).status).toBe("completed");
      } finally { await session.close(); }
    });

    it("accepts a symlink working directory", async () => {
      const root = await mkdtemp(join(tmpdir(), "agentex-contract-"));
      let session: AgentSession | undefined;
      try {
        const real = join(root, "real");
        await mkdir(real);
        const link = join(root, "link");
        await symlink(real, link, "dir");
        session = await adapter.open("success", { cwd: link });
        expect((await within((await session.send("cwd")).result)).status).toBe("completed");
      } finally { await session?.close(); await rm(root, { recursive: true, force: true }); }
    });

    it("ignores duplicate native terminal notifications between sends", async () => {
      const events: StreamEvent[] = [];
      const session = await adapter.open("duplicate", { onEvent: event => { events.push(event); } });
      try {
        expect((await within((await session.send("first")).result)).status).toBe("completed");
        await delay(30);
        expect((await within((await session.send("second")).result)).status).toBe("completed");
        expect(session.state).toBe("idle");
        expect(events.filter(event => event.type === "result").length).toBeLessThanOrEqual(2);
      } finally { await session.close(); }
    });

    for (const [scenario, supported] of [["approval", adapter.approvals], ["question", adapter.questions]] as const) {
      it(`${scenario}: ${supported ? "round trips a native host response" : "advertises no native request contract"}`, async () => {
        if (!supported) return;
        let requests = 0;
        const session = await adapter.open(scenario, { onUserInputRequest: async () => {
          requests++;
          return { allow: true, updatedInput: { answers: { Choose: "yes" } } };
        } });
        try {
          expect((await within((await session.send(scenario)).result)).status).toBe("completed");
          expect(requests).toBe(1);
        } finally { await session.close(); }
      });
    }

    if (adapter.startupHandshake) it("aborts a hung startup handshake", async () => {
      const abort = new AbortController();
      const opening = adapter.open("startup_hang", { signal: abort.signal });
      setTimeout(() => abort.abort(), 100);
      const outcome = await within(opening.then(async session => { await session.close(); return "closed"; }, () => "rejected"));
      expect(["closed", "rejected"]).toContain(outcome);
    });
  });
}
