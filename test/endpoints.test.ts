import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import anthropicCompat from "../extensions/index.ts";
import { object, objects, type JsonObject } from "../extensions/anthropic-compat/json.ts";
import { CHECKPOINT_TYPE, TEMPLATE_TYPE } from "../extensions/anthropic-compat/protocol.ts";
import { activeCheckpoint } from "../extensions/anthropic-compat/runtime.ts";
import { block, summaryResponse, textResponse } from "./support/fixtures.ts";

// Providers other than Pi's `anthropic` reach the extension through the endpoints that the
// configuration lists. `https://api.anthropic.com` is configured by default.

const GATEWAY = "https://gateway.invalid/custom/conn_1/messages";

type Sent = { url: string; method: string; key: string | null; body: JsonObject | undefined };

const claude = (id: string) => ({
  id,
  name: `${id} fixture`,
  reasoning: false,
  input: ["text"],
  contextWindow: 200_000,
  maxTokens: 64_000,
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  // Offline tests inspect complete request bodies, so Pi's message threads stay off.
  compat: { supportsMessageThreads: false },
});

async function fixture(t: TestContext, config: JsonObject, options: { supported?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-anthropic-endpoints-"));
  const agentDir = join(root, "agent");
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "pi-anthropic-compat.json"), JSON.stringify(config));
  const modelsPath = join(agentDir, "models.json");
  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: {
        anthropic: { compat: { supportsMessageThreads: false } },
        // A second direct provider with its own key, next to a Claude subscription.
        "anthropic-api": {
          baseUrl: "https://api.anthropic.com",
          api: "anthropic-messages",
          apiKey: "second-key",
          models: [claude("claude-opus-5-5")],
        },
        // A gateway that serves only `/messages`. Pi's Anthropic SDK appends `/v1/messages`,
        // which lands in the fragment and is not sent.
        byok: {
          baseUrl: `${GATEWAY}#`,
          api: "anthropic-messages",
          apiKey: "gateway-key",
          models: [claude("claude-opus-5-5"), claude("claude-haiku-5-5")],
        },
        elsewhere: {
          baseUrl: "https://proxy.invalid",
          api: "anthropic-messages",
          apiKey: "proxy-key",
          models: [claude("claude-opus-5-5")],
        },
      },
    }),
  );
  const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
  process.env["PI_CODING_AGENT_DIR"] = agentDir;
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
    else process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  });
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath,
    modelsStorePath: join(agentDir, "models-store.json"),
    allowModelNetwork: false,
  });
  await modelRuntime.setRuntimeApiKey("anthropic", "subscription-key");
  const sent: Sent[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = request.method === "POST" ? object(await request.json()) : undefined;
    sent.push({
      url: `${url.origin}${url.pathname}`,
      method: request.method,
      key: request.headers.get("x-api-key"),
      body,
    });
    if (request.method === "GET") {
      const supported = options.supported ?? true;
      return Response.json({ capabilities: { compaction: { summarize: { supported } } } });
    }
    const model = typeof body?.["model"] === "string" ? body["model"] : "claude-opus-5-5";
    return body?.["compaction"] ? Response.json(summaryResponse(model)) : textResponse(100, model);
  };
  t.mock.method(globalThis, "fetch", fetcher);

  const warnings: string[] = [];
  const open = async (provider: string, id: string): Promise<AgentSession> => {
    const model = modelRuntime.getModel(provider, id);
    assert.ok(model, `models.json supplies ${provider}/${id}`);
    const settingsManager = SettingsManager.inMemory({
      retry: { enabled: false, provider: { maxRetries: 0 } },
      compaction: { enabled: false, reserveTokens: 16_384, keepRecentTokens: 1 },
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd: root,
      agentDir,
      settingsManager,
      extensionFactories: [anthropicCompat],
      systemPromptOverride: () => "Synthetic system.",
      appendSystemPromptOverride: () => [],
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const { session } = await createAgentSession({
      cwd: root,
      agentDir,
      modelRuntime,
      settingsManager,
      sessionManager: SessionManager.inMemory(root),
      resourceLoader,
      model,
      thinkingLevel: "off",
      noTools: "all",
    });
    const errors: string[] = [];
    await session.bindExtensions({
      onError: (error) => errors.push(`${error.event}: ${error.error}`),
      uiContext: {
        ...session.extensionRunner.getUIContext(),
        notify: (message, level) => {
          if (level === "error") errors.push(message);
          if (level === "warning") warnings.push(message);
        },
      },
    });
    t.after(() => {
      assert.deepEqual(errors, []);
      session.dispose();
    });
    return session;
  };
  return { sent, open, modelRuntime, warnings };
}

const posts = (sent: Sent[]) => sent.filter((request) => request.method === "POST");
const summaries = (sent: Sent[]) => posts(sent).filter((request) => request.body?.["compaction"]);
const leadsWithBlock = (request: Sent | undefined) =>
  JSON.stringify(objects(request?.body?.["messages"])[0]) ===
  JSON.stringify({ role: "assistant", content: [block] });
const templates = (session: AgentSession) =>
  session.sessionManager
    .getBranch()
    .filter((entry) => entry.type === "custom" && entry.customType === TEMPLATE_TYPE);

test("a second provider at api.anthropic.com compacts natively with its own key", async (t) => {
  const { sent, open } = await fixture(t, { enabled: true });
  const session = await open("anthropic-api", "claude-opus-5-5");
  await session.prompt("Remember the synthetic project Lantern.");
  await session.compact();
  await session.prompt("Continue.");

  assert.ok(activeCheckpoint(session.sessionManager.getBranch()));
  // The model is not listed, so the Models API decides.
  assert.deepEqual(
    sent.filter((request) => request.method === "GET").map((request) => request.url),
    ["https://api.anthropic.com/v1/models/claude-opus-5-5"],
  );
  assert.equal(summaries(sent).length, 1);
  assert.ok(leadsWithBlock(posts(sent).at(-1)), "the turn after compaction replays the block");
  assert.deepEqual(new Set(sent.map((request) => request.key)), new Set(["second-key"]));
});

test("a model listed for the default endpoint skips the live check", async (t) => {
  const { sent, open } = await fixture(t, {
    enabled: true,
    endpoints: { "https://api.anthropic.com": { models: ["claude-opus-5-5"] } },
  });
  const session = await open("anthropic", "claude-opus-5-5");
  await session.prompt("Remember the synthetic project Lantern.");
  await session.compact();

  assert.ok(activeCheckpoint(session.sessionManager.getBranch()));
  assert.equal(sent.filter((request) => request.method === "GET").length, 0);
  assert.equal(summaries(sent).length, 1);
});

test("a configured gateway serves its listed models without live checks", async (t) => {
  const { sent, open } = await fixture(t, {
    enabled: true,
    endpoints: { [GATEWAY]: { models: ["claude-opus-5-5"], liveCheck: false } },
  });
  const session = await open("byok", "claude-opus-5-5");
  await session.prompt("Remember the synthetic project Lantern.");
  await session.compact();
  await session.prompt("Continue.");

  assert.ok(activeCheckpoint(session.sessionManager.getBranch()));
  assert.equal(sent.filter((request) => request.method === "GET").length, 0);
  assert.deepEqual(new Set(sent.map((request) => request.url)), new Set([GATEWAY]));
  assert.deepEqual(new Set(sent.map((request) => request.key)), new Set(["gateway-key"]));
  assert.equal(summaries(sent).length, 1);
  assert.ok(leadsWithBlock(posts(sent).at(-1)), "the turn after compaction replays the block");
});

test("an unlisted model at a gateway without live checks keeps Pi's compaction", async (t) => {
  const { sent, open } = await fixture(t, {
    enabled: true,
    endpoints: { [GATEWAY]: { models: ["claude-opus-5-5"], liveCheck: false } },
  });
  const session = await open("byok", "claude-haiku-5-5");
  await session.prompt("Remember the synthetic project Lantern.");
  await session.compact();

  const compaction = session.sessionManager
    .getBranch()
    .findLast((entry) => entry.type === "compaction");
  assert.ok(compaction?.type === "compaction");
  assert.notEqual(object(compaction.details ?? {})["type"], CHECKPOINT_TYPE);
  assert.equal(summaries(sent).length, 0);
  assert.equal(sent.filter((request) => request.method === "GET").length, 0);
  assert.equal(templates(session).length, 0, "requests of unsupported models are not recorded");
});

test("a provider outside the configured endpoints is left to Pi", async (t) => {
  const { sent, open } = await fixture(t, { enabled: true });
  const session = await open("elsewhere", "claude-opus-5-5");
  await session.prompt("Remember the synthetic project Lantern.");
  await session.compact();

  assert.equal(activeCheckpoint(session.sessionManager.getBranch()), undefined);
  assert.equal(summaries(sent).length, 0);
  assert.equal(sent.filter((request) => request.method === "GET").length, 0);
  assert.equal(templates(session).length, 0);
});

test("a model the Models API reports as unsupported keeps Pi's compaction without a recorded turn", async (t) => {
  const { sent, open, modelRuntime, warnings } = await fixture(
    t,
    { enabled: true },
    { supported: false },
  );
  // The turn goes to a provider outside the configured endpoints, so the extension records nothing.
  const session = await open("elsewhere", "claude-opus-5-5");
  await session.prompt("Remember the synthetic project Lantern.");
  assert.equal(templates(session).length, 0);
  const unsupported = modelRuntime.getModel("anthropic", "claude-haiku-4-5");
  assert.ok(unsupported);
  await session.setModel(unsupported);
  await session.compact();

  const compaction = session.sessionManager
    .getBranch()
    .findLast((entry) => entry.type === "compaction");
  assert.ok(compaction?.type === "compaction", "Pi's compaction ran");
  assert.notEqual(object(compaction.details ?? {})["type"], CHECKPOINT_TYPE);
  assert.deepEqual(
    sent.filter((request) => request.method === "GET").map((request) => request.url),
    ["https://api.anthropic.com/v1/models/claude-haiku-4-5"],
  );
  assert.equal(summaries(sent).length, 0);
  assert.deepEqual(warnings, [
    "This model does not support native compaction. Pi compaction remains available.",
  ]);
});
