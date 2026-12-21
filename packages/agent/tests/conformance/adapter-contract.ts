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
    it("preserves string sends and settles one result per native turn", async () => {
      const session = await adapter.open("success");
      try {
        const first = await session.send("first");
        expect(first.uuid).toBeTruthy();
        expect((await within(first.result)).status).toBe("completed");
        const second = await sessionControls(session).sendMessage({ content: [{ type: "text", text: "second" }] });
        expect(second.status).toBe("ok");
        if (second.status === "ok") expect((await within(second.value.result)).status).toBe("completed");
      } finally { await session.close(); }
    });

    it("reports unsupported native operations without side effects", async () => {
      const session = await adapter.open("success");
      try {
        const controls = sessionControls(session);
        const caps = controls.capabilities;
        if (!caps.fork.includes("message")) expect((await controls.fork({ kind: "message", id: "missing" })).status).toBe("unsupported");
        if (!caps.revert.includes("before_message")) expect((await controls.revert({ kind: "before_message", id: "missing" })).status).toBe("unsupported");
        if (!caps.snapshot) expect((await controls.snapshot()).status).toBe("unsupported");
        if (!caps.backgroundProcesses) {
          expect((await controls.listBackgroundProcesses()).status).toBe("unsupported");
          expect((await controls.terminateBackgroundProcess("missing")).status).toBe("unsupported");
        }
        if (!caps.stopTask) expect((await controls.stopTask("missing")).status).toBe("unsupported");
        if (!caps.imageSources.includes("url")) expect((await controls.sendMessage({ content: [{ type: "image", source: { type: "url", url: "https://example.invalid/image.png" } }] })).status).toBe("unsupported");
        expect((await controls.reconfigure({ serviceTier: "not-a-supported-tier", thinking: "not-a-level" })).status).toBe("unsupported");
        expect(session.state).toBe("idle");
      } finally { await session.close(); }
    });

    it("rejects stale-turn steering without starting another turn", async () => {
      const session = await adapter.open("success");
      try {
        const controls = sessionControls(session);
        const result = await controls.steer({ content: [{ type: "text", text: "stale" }] }, "old-turn");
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
        const result = await within(handle.result);
        expect(result.status).not.toBe("completed");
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
