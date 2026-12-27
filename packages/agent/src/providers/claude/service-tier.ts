import type { ProviderServiceTier } from "../../types.js";
import { record } from "../../utils/jsonl-lines.js";
import { olderThan, ServiceTierConfigurationError } from "../../utils/service-tier.js";

export function claudeFastModel(model: string | undefined): boolean {
  const base = model?.replace(/\[1m\]$/, "");
  return base === "opus" || /^claude-opus-(?:5-5|5|4-8)(?:-\d{8})?$/.test(base ?? "");
}

function resolveFastModel(model: string | undefined, env: Record<string, string>): string | undefined {
  const base = model?.replace(/\[1m\]$/, "");
  return base === "opus" ? env["ANTHROPIC_DEFAULT_OPUS_MODEL"] ?? base : base;
}

function fastUnavailableReason(env: Record<string, string>): string | undefined {
  const enabled = (key: string) => /^(?:1|true)$/i.test(env[key] ?? "");
  const routes = [
    ["CLAUDE_CODE_USE_BEDROCK", "Amazon Bedrock"],
    ["CLAUDE_CODE_USE_MANTLE", "Amazon Bedrock Mantle"],
    ["CLAUDE_CODE_USE_VERTEX", "Google Cloud Agent Platform"],
    ["CLAUDE_CODE_USE_FOUNDRY", "Microsoft Foundry"],
    ["CLAUDE_CODE_USE_ANTHROPIC_AWS", "Claude Platform on AWS"],
  ] as const;
  for (const [flag, name] of routes) {
    if (enabled(flag)) return `Claude Code Fast mode is not supported on ${name}`;
  }
  if (env["ANTHROPIC_BEDROCK_BASE_URL"] || env["ANTHROPIC_BEDROCK_MANTLE_BASE_URL"]) return "Claude Code Fast mode is not supported on Amazon Bedrock";
  if (enabled("CLAUDE_CODE_DISABLE_FAST_MODE")) return "Disabled by CLAUDE_CODE_DISABLE_FAST_MODE";
  return undefined;
}

export function claudeSettingsEnv(env: Record<string, string>, settings: Record<string, unknown>): Record<string, string> {
  const supplied = record(settings["env"]) ?? {};
  return { ...env, ...Object.fromEntries(Object.entries(supplied).filter((entry): entry is [string, string] => typeof entry[1] === "string")) };
}

export function claudeServiceTiers(model: string, version: string | null, env: Record<string, string>): ProviderServiceTier[] | undefined {
  if (olderThan(version, [2, 1, 205])) return undefined;
  const tiers: ProviderServiceTier[] = [{ id: "default", name: "Standard", availability: "available" }];
  const resolved = resolveFastModel(model, env);
  const reason = fastUnavailableReason(env);
  if (claudeFastModel(resolved)) tiers.push({ id: "fast", name: "Fast", availability: reason ? "unavailable" : "unknown",
    reason: reason ?? "Account access, organization policy, and capacity are enforced by Claude Code" });
  return tiers;
}

/** The `fastMode` a validated tier selects, or a throw naming why it can't. */
export function claudeFastMode(tier: string, version: string | null, model: string | undefined,
  settings: Record<string, unknown>, env: Record<string, string>): boolean {
  if (tier !== "fast" && tier !== "default") throw new ServiceTierConfigurationError("invalid_tier", "Claude serviceTier must be default or fast");
  const fast = tier === "fast";
  // Standard is what every version runs at. An older one ignores the setting.
  if (fast && olderThan(version, [2, 1, 205])) throw new ServiceTierConfigurationError("unsupported_runtime", "Fast mode requires Claude Code 2.1.205 or newer");
  if (Object.hasOwn(settings, "fastMode") && settings["fastMode"] !== fast) throw new ServiceTierConfigurationError("conflicting_settings", "config.serviceTier conflicts with --settings fastMode");
  if (fast) {
    const effectiveEnv = claudeSettingsEnv(env, settings);
    const reason = fastUnavailableReason(effectiveEnv);
    if (reason || settings["fastModePerSessionOptIn"] === true) {
      throw new ServiceTierConfigurationError("unavailable", reason ?? "Claude Fast mode is disabled by per-session settings");
    }
    // Require an explicit choice so enabling Fast never silently upgrades Sonnet.
    const selectedModel = model ?? (typeof settings["model"] === "string" ? settings["model"] : undefined);
    const resolvedModel = resolveFastModel(selectedModel, effectiveEnv);
    if (!claudeFastModel(resolvedModel)) throw new ServiceTierConfigurationError("unsupported_model", "Claude Fast mode requires an explicit supported Opus model (for example config.model = opus)");
  }
  return fast;
}
