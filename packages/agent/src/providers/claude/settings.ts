/**
 * The settings file a Claude run starts with.
 *
 * Fast mode and Ultracode have no flag of their own that covers every case, so
 * both go through `--settings`. Claude Code reads only the last `--settings` it
 * is given, so they share one file, merged with whatever the host passed.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { ServiceTierConfigurationError, UltracodeConfigurationError, type ProviderConfig } from "../../types.js";
import type { ResolvedBinary } from "../../utils/binary.js";
import { record } from "../../utils/jsonl-lines.js";
import { serviceTierRuntimeVersion, validateServiceTier, versionAtLeast } from "../../utils/service-tier.js";
import { claudeFastMode } from "./service-tier.js";

/** Whether `config` chooses anything that travels in the settings file. */
export function claudeNeedsSettings(config: ProviderConfig | undefined): config is ProviderConfig {
  return config?.serviceTier !== undefined || config?.ultracode !== undefined;
}

/** Read the CLI's final --settings value without mutating it or running hooks. */
export async function readClaudeSettings(config: ProviderConfig, cwd: string, model?: string) {
  const conflict = (message: string) => config.serviceTier === undefined && config.ultracode !== undefined
    ? new UltracodeConfigurationError("conflicting_settings", message)
    : new ServiceTierConfigurationError("conflicting_settings", message);
  const original = config.extraArgs ?? [];
  const args: string[] = [];
  let settingsValue: string | undefined;
  let selectedModel = model;
  for (let i = 0; i < original.length; i++) {
    const arg = original[i]!;
    if (arg === "--settings") {
      settingsValue = original[++i];
      if (!settingsValue) throw conflict("--settings requires a JSON object or file");
    } else if (arg.startsWith("--settings=")) settingsValue = arg.slice(11);
    else {
      args.push(arg);
      if (arg === "--model") selectedModel = original[i + 1];
      else if (arg.startsWith("--model=")) selectedModel = arg.slice(8);
    }
  }
  let settings: Record<string, unknown> = {};
  if (settingsValue !== undefined) {
    try {
      const raw = settingsValue.trim().startsWith("{") ? settingsValue : await readFile(resolve(cwd, settingsValue), "utf8");
      const parsed = record(JSON.parse(raw));
      if (!parsed) throw new Error("Not an object");
      settings = parsed;
    } catch { throw conflict("Could not read --settings as a JSON object; no inference was started"); }
  }
  return { args, settings, selectedModel };
}

/** Preserve other settings in a private file, never copied into process argv. */
export async function prepareClaudeSettings(config: ProviderConfig, model: string | undefined, binary: ResolvedBinary,
  cwd: string, env: Record<string, string>, signal?: AbortSignal): Promise<{ args: string[]; path: string | null }> {
  const tier = validateServiceTier(config.serviceTier);
  const { ultracode } = config;
  if (tier === undefined && ultracode === undefined) return { args: config.extraArgs ?? [], path: null };
  // Turning Ultracode off is safe on every version: older ones ignore the key.
  const version = tier !== undefined || ultracode ? await serviceTierRuntimeVersion(binary, cwd, env, signal) : null;
  const { args, settings, selectedModel } = await readClaudeSettings(config, cwd, model);
  const merged = { ...settings };
  if (tier !== undefined) merged["fastMode"] = claudeFastMode(tier, version, selectedModel, settings, env);
  if (ultracode !== undefined) {
    // Before 2.1.284 the setting did nothing below xhigh, so it would be dropped silently.
    if (ultracode && !versionAtLeast(version, [2, 1, 284])) throw new UltracodeConfigurationError("unsupported_runtime", "Ultracode as a setting requires Claude Code 2.1.284 or newer");
    if (Object.hasOwn(settings, "ultracode") && settings["ultracode"] !== ultracode) throw new UltracodeConfigurationError("conflicting_settings", "config.ultracode conflicts with --settings ultracode");
    merged["ultracode"] = ultracode;
  }
  const dir = await mkdtemp(join(tmpdir(), "agentex-settings-"));
  const file = join(dir, "settings.json");
  try { await writeFile(file, JSON.stringify(merged), { mode: 0o600 }); }
  catch (error) { await rm(dir, { recursive: true, force: true }); throw error; }
  return { args: [...args, "--settings", file], path: file };
}
