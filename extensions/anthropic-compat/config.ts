import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { isObject, object, type JsonObject } from "./json.ts";

/** An Anthropic Messages endpoint that serves native compaction. */
export type Endpoint = {
  /** Models known to support native compaction at this endpoint. They skip the live check. */
  models: string[];
  /**
   * Ask the endpoint's Models API whether a model that `models` does not list supports native
   * compaction. Off: only listed models are supported.
   */
  liveCheck: boolean;
};

/** Endpoints by URL, without query or fragment, as `endpointUrl` returns it. */
export type Endpoints = Readonly<Record<string, Endpoint>>;

export type Config = {
  enabled: boolean;
  keepRecentTokens: number;
  maxSummaryTokens: number;
  timeoutSeconds: number;
  /** Replaces the default summary guidance. `null` keeps the default. */
  summaryInstructions: string | null;
  endpoints: Endpoints;
};

export const ANTHROPIC_ENDPOINT = "https://api.anthropic.com";

/** Anthropic's limit on compaction instructions is 16,384 characters; this leaves room for the rest. */
export const MAX_INSTRUCTIONS_LENGTH = 16_000;

export const DEFAULT_CONFIG: Config = {
  enabled: false,
  keepRecentTokens: 0,
  maxSummaryTokens: 4096,
  timeoutSeconds: 120,
  summaryInstructions: null,
  endpoints: { [ANTHROPIC_ENDPOINT]: { models: [], liveCheck: true } },
};

/**
 * The endpoint form of an absolute http or https URL: scheme, host, port, and path without a
 * trailing slash. Query and fragment are dropped, so a Pi base URL such as
 * `https://gateway.example/messages#` matches. Returns undefined for any other text.
 */
export function endpointUrl(text: string): string | undefined {
  if (!URL.canParse(text)) return undefined;
  const url = new URL(text);
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function parseEndpoint(url: string, value: unknown): Endpoint {
  if (!isObject(value)) throw new Error(`endpoints[${JSON.stringify(url)}] must be an object.`);
  const models = value["models"] ?? [];
  if (
    !Array.isArray(models) ||
    !models.every((model): model is string => typeof model === "string" && model.trim() !== "")
  ) {
    throw new Error(`endpoints[${JSON.stringify(url)}].models must list nonempty model IDs.`);
  }
  const liveCheck = value["liveCheck"] ?? true;
  if (typeof liveCheck !== "boolean") {
    throw new Error(`endpoints[${JSON.stringify(url)}].liveCheck must be a boolean.`);
  }
  return { models: [...new Set(models.map((model) => model.trim()))], liveCheck };
}

/** An entry replaces the inherited entry for the same URL. Other inherited entries stay. */
function parseEndpoints(value: unknown, base: Endpoints): Endpoints {
  if (!isObject(value)) throw new Error("endpoints must be an object keyed by endpoint URL.");
  const result: Record<string, Endpoint> = { ...base };
  const seen = new Set<string>();
  for (const [key, entry] of Object.entries(value)) {
    const url = endpointUrl(key);
    if (url === undefined) {
      throw new Error(`Endpoint ${JSON.stringify(key)} must be an absolute https or http URL.`);
    }
    if (seen.has(url)) throw new Error(`endpoints lists ${url} more than once.`);
    seen.add(url);
    result[url] = parseEndpoint(key, entry);
  }
  return result;
}

export type ConfigFile = { file: string; text: string | undefined; data: JsonObject };

export function readConfigFile(file: string): ConfigFile {
  if (!existsSync(file)) return { file, text: undefined, data: {} };
  const text = readFileSync(file, "utf8");
  return { file, text, data: object(JSON.parse(text)) };
}

export function parseConfig(data: JsonObject, base: Config = DEFAULT_CONFIG): Config {
  const result = { ...base };
  if (data["enabled"] !== undefined) {
    if (typeof data["enabled"] !== "boolean") throw new Error("enabled must be a boolean.");
    result.enabled = data["enabled"];
  }
  for (const [key, minimum, maximum] of [
    ["keepRecentTokens", 0, 200000],
    ["maxSummaryTokens", 1024, 32768],
    ["timeoutSeconds", 10, 600],
  ] as const) {
    const value = data[key];
    if (value === undefined) continue;
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < minimum ||
      value > maximum
    ) {
      throw new Error(`${key} must be an integer from ${minimum} to ${maximum}.`);
    }
    result[key] = value;
  }
  const instructions = data["summaryInstructions"];
  if (instructions !== undefined) {
    const text = typeof instructions === "string" ? instructions.trim() : undefined;
    if (instructions !== null && !text) {
      throw new Error("summaryInstructions must be a nonempty string or null.");
    }
    if (text && text.length > MAX_INSTRUCTIONS_LENGTH) {
      throw new Error("summaryInstructions exceeds 16,000 characters.");
    }
    result.summaryInstructions = text ?? null;
  }
  if (data["endpoints"] !== undefined) {
    result.endpoints = parseEndpoints(data["endpoints"], base.endpoints);
  }
  return result;
}

export function loadConfig(cwd: string, trusted: boolean, agentDir = getAgentDir()) {
  const global = readConfigFile(join(agentDir, "pi-anthropic-compat.json"));
  const globalConfig = parseConfig(global.data);
  const projectFile = join(cwd, CONFIG_DIR_NAME, "pi-anthropic-compat.json");
  const target = trusted && existsSync(projectFile) ? readConfigFile(projectFile) : global;
  return { config: parseConfig(target.data, globalConfig), target };
}
