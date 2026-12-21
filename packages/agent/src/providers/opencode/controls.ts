import { UNSUPPORTED_CONTROLS, type ControlCapabilities } from "../../control-plane.js";

export const OPENCODE_CONTROLS: ControlCapabilities = { ...UNSUPPORTED_CONTROLS, resume: true, fork: ["latest", "before_message"], snapshot: true, revert: ["before_message"], revertMayStopBackgroundTasks: true, imageSources: ["url", "base64", "file"], structuredOutput: true, liveConfiguration: ["model", "effort", "modeId"], stopTask: true, terminalStatus: "native", approvalsSurviveRestart: false };

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Read only the selected server's prompt format contract, following local schema refs. */
export function supportsOpenCodeStructuredOutput(document: unknown): boolean {
  const root = record(document);
  const paths = record(root["paths"]);
  const post = record(record(paths["/session/{sessionID}/message"])["post"]);
  const body = record(record(record(post["requestBody"])["content"])["application/json"])["schema"];
  const resolve = (node: unknown): Record<string, unknown> => {
    let value = record(node);
    const visited = new Set<string>();
    while (typeof value["$ref"] === "string") {
      const ref = value["$ref"];
      if (!ref.startsWith("#/") || visited.has(ref)) return {};
      visited.add(ref);
      let target: unknown = root;
      for (const key of ref.slice(2).split("/")) target = record(target)[key.replace(/~1/g, "/").replace(/~0/g, "~")];
      value = record(target);
    }
    return value;
  };
  const branches = (node: Record<string, unknown>) => ["anyOf", "oneOf", "allOf"].flatMap(key => Array.isArray(node[key]) ? node[key] as unknown[] : []);
  const isJsonFormat = (node: unknown, depth = 0): boolean => {
    if (depth > 20) return false;
    const value = resolve(node);
    const props = record(value["properties"]);
    const type = resolve(props["type"]);
    if ((type["const"] === "json_schema" || Array.isArray(type["enum"]) && type["enum"].includes("json_schema")) && props["schema"] !== undefined) return true;
    return branches(value).some(part => isJsonFormat(part, depth + 1));
  };
  const hasFormat = (node: unknown, depth = 0): boolean => {
    if (depth > 20) return false;
    const value = resolve(node);
    if (isJsonFormat(record(value["properties"])["format"])) return true;
    return branches(value).some(part => hasFormat(part, depth + 1));
  };
  return hasFormat(body);
}

export function openCodeSchemaMethod(document: unknown, path: string, method: string): boolean {
  return Boolean(record(record(record(document)["paths"])[path])[method]);
}
