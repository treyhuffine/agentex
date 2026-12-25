import { describe, expect, it } from "vitest";
import { claudeEffortsFromHelp } from "../../../src/providers/claude/discovery.js";
import { CLAUDE_EFFORTS, claudeEffortFlagValue } from "../../../src/providers/claude/effort.js";

/** `claude --help` renders the accepted list on a wrapped continuation line. */
const HELP = [
  "Options:",
  "  --effort <level>                      Effort level for the current session",
  "                                        (low, medium, high, xhigh, max)",
  "  --environment <environment_id>        Create a new cloud session that runs on",
  "                                        the given self-hosted environment",
  "  --model <model>                       Model for the current session (e.g.",
  "                                        'fable', 'opus', or 'sonnet')",
].join("\n");

describe("Claude effort vocabulary", () => {
  it("has no Ultracode rung: it is a switch, not an effort", () => {
    expect(CLAUDE_EFFORTS.at(-1)).toBe("max");
    expect(CLAUDE_EFFORTS).not.toContain("ultra");
  });

  it("sends every effort as it is", () => {
    for (const effort of [...CLAUDE_EFFORTS, "unheard-of"]) {
      expect(claudeEffortFlagValue(effort)).toBe(effort);
      expect(claudeEffortFlagValue(effort, true)).toBe(effort);
    }
  });

  it.each(["ultra", "ultracode"])("reads %s as xhigh with Ultracode on, until the host says which", (effort) => {
    expect(claudeEffortFlagValue(effort)).toBe("ultracode");
    // The flag beats the setting, so an explicit choice sends only the effort.
    expect(claudeEffortFlagValue(effort, true)).toBe("xhigh");
    expect(claudeEffortFlagValue(effort, false)).toBe("xhigh");
  });
});

describe("claudeEffortsFromHelp", () => {
  it("reads the wrapped list and stops before the next option", () => {
    expect(claudeEffortsFromHelp(HELP)).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  it("does not claim the model option's parenthetical", () => {
    expect(claudeEffortsFromHelp(HELP)).not.toContain("fable");
    expect(claudeEffortsFromHelp(HELP)).not.toContain("opus");
  });

  it("leaves out the flag's Ultracode shorthand, which is not an effort", () => {
    expect(claudeEffortsFromHelp("  --effort <level>  Effort (low, max, ultracode)"))
      .toEqual(["low", "max"]);
  });

  it("surfaces a value newer than this library, since help is real enumeration", () => {
    expect(claudeEffortsFromHelp("  --effort <level>  Effort (low, unheard-of)"))
      .toEqual(["low", "unheard-of"]);
  });

  it("returns nothing when the option or its list is absent, so probing takes over", () => {
    expect(claudeEffortsFromHelp("Options:\n  --model <model>  Model (opus, sonnet)")).toEqual([]);
    expect(claudeEffortsFromHelp("Options:\n  --effort <level>  Effort level")).toEqual([]);
    expect(claudeEffortsFromHelp("")).toEqual([]);
  });
});
