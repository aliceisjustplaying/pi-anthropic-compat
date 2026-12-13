import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  DefaultResourceLoader,
  type ExtensionAPI,
  type InlineExtension,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import anthropicCompat from "../extensions/index.ts";
import { object, objects, type JsonObject } from "../extensions/anthropic-compat/json.ts";
import { PROMPT_FIRST_TYPE } from "../extensions/anthropic-compat/prompt-order.ts";
import { TEMPLATE_TYPE } from "../extensions/anthropic-compat/protocol.ts";
import { activeCheckpoint } from "../extensions/anthropic-compat/runtime.ts";
import { SESSION_SETTINGS_TYPE } from "../extensions/anthropic-compat/settings.ts";
import { REQUEST_TYPE } from "../extensions/anthropic-compat/tail.ts";
import { sessionSettingsEntry } from "../extensions/settings-session.ts";
import { block, summaryResponse, textResponse } from "./support/fixtures.ts";

// Pi accepts a prompt while it still runs `session_start` handlers, one extension after another.
// These tests load an extension before this one whose `session_start` handler waits for the test,
// and run a turn or a compaction in that window, before this extension's `session_start` handler.

const MODEL_ID = "claude-opus-5-5";
const SECOND_PROVIDER = "anthropic-api";

type SentRequest = { body: JsonObject; afterSetup: boolean };

type Hold = {
  /** The earlier extension's `session_start` handler is running. */
  started: Promise<void>;
  /** Let the earlier extension's `session_start` handler finish. */
  release: () => void;
};

/** An extension that holds `session_start`, and optionally sends a user message from it. */
function slowSessionStart(message?: string): { hold: Hold; extension: InlineExtension } {
  let started = (): void => {};
  let release = (): void => {};
  const finished = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hold: Hold = {
    started: new Promise((resolve) => {
      started = resolve;
    }),
    release,
  };
  const factory = (pi: ExtensionAPI): void => {
    pi.on("session_start", async () => {
      if (message !== undefined) pi.sendUserMessage(message);
      started();
      await finished;
    });
  };
  return { hold, extension: { name: "slow-session-start", factory } };
}

type Fixture = {
  cwd: string;
  agentDir: string;
  sessionDir: string;
  modelRuntime: ModelRuntime;
  requests: SentRequest[];
  /** Input tokens that each answered turn reports. */
  usage: { inputTokens: number };
  /** Whether this extension has run its `session_start` handler. */
  setup: { done: boolean };
  extensionErrors: string[];
  notices: string[];
};

async function fixture(t: TestContext, config: JsonObject): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "pi-anthropic-startup-"));
  const cwd = join(root, "cwd");
  const agentDir = join(root, "agent");
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "pi-anthropic-compat.json"), JSON.stringify(config));
  // Offline tests inspect complete request bodies, so Pi's message threads stay off.
  const modelsPath = join(agentDir, "models.json");
  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: {
        anthropic: { compat: { supportsMessageThreads: false } },
        // A second direct provider with its own key. The extension registers its provider wrapper
        // for it when a request needs it, not while the extension loads.
        [SECOND_PROVIDER]: {
          baseUrl: "https://api.anthropic.com",
          api: "anthropic-messages",
          apiKey: "second-key",
          models: [
            {
              id: MODEL_ID,
              reasoning: false,
              input: ["text"],
              contextWindow: 200_000,
              maxTokens: 64_000,
              compat: { supportsMessageThreads: false },
            },
          ],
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
  await modelRuntime.setRuntimeApiKey("anthropic", "test-only");
  const result: Fixture = {
    cwd,
    agentDir,
    sessionDir: join(agentDir, "sessions"),
    modelRuntime,
    requests: [],
    usage: { inputTokens: 100 },
    setup: { done: false },
    extensionErrors: [],
    notices: [],
  };
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(new URL(request.url).origin, "https://api.anthropic.com");
    if (request.method === "GET") {
      return Response.json({ capabilities: { compaction: { summarize: { supported: true } } } });
    }
    const body = object(await request.json());
    result.requests.push({ body, afterSetup: result.setup.done });
    return body["compaction"]
      ? Response.json(summaryResponse(MODEL_ID))
      : textResponse(result.usage.inputTokens, MODEL_ID);
  };
  t.mock.method(globalThis, "fetch", fetcher);
  return result;
}

function settings(compaction: boolean): SettingsManager {
  return SettingsManager.inMemory({
    retry: { enabled: false, provider: { maxRetries: 0 } },
    compaction: { enabled: compaction, reserveTokens: 16_384, keepRecentTokens: 1 },
  });
}

/** Extensions in load order: the held one, this one, and a marker that runs after this one. */
function extensions(context: Fixture, slow: InlineExtension | undefined): InlineExtension[] {
  return [
    ...(slow ? [slow] : []),
    { name: "pi-anthropic-compat", factory: anthropicCompat },
    {
      name: "setup-marker",
      factory: (pi: ExtensionAPI) => {
        pi.on("session_start", () => {
          context.setup.done = true;
        });
      },
    },
  ];
}

const resourceOptions = {
  systemPromptOverride: () => "Synthetic system.",
  appendSystemPromptOverride: () => [],
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
};

async function openSession(
  context: Fixture,
  options: {
    slow?: InlineExtension;
    compaction?: boolean;
    sessionManager: SessionManager;
    provider?: string;
  },
): Promise<AgentSession> {
  const provider = options.provider ?? "anthropic";
  const model = context.modelRuntime.getModel(provider, MODEL_ID);
  assert.ok(model, `Pi supplies ${provider}/${MODEL_ID}`);
  const settingsManager = settings(options.compaction ?? false);
  const resourceLoader = new DefaultResourceLoader({
    cwd: context.cwd,
    agentDir: context.agentDir,
    settingsManager,
    extensionFactories: extensions(context, options.slow),
    ...resourceOptions,
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const { session } = await createAgentSession({
    cwd: context.cwd,
    agentDir: context.agentDir,
    modelRuntime: context.modelRuntime,
    settingsManager,
    sessionManager: options.sessionManager,
    resourceLoader,
    model,
    thinkingLevel: "off",
    noTools: "all",
  });
  return session;
}

function bind(context: Fixture, session: AgentSession): Promise<void> {
  return session.bindExtensions({
    onError(error) {
      context.extensionErrors.push(`${error.event}: ${error.error}`);
    },
    uiContext: {
      ...session.extensionRunner.getUIContext(),
      notify: (message, level) => {
        context.notices.push(`${level}: ${message}`);
      },
    },
  });
}

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (condition()) return;
    await delay(10);
  }
  assert.fail(`Timed out waiting until ${what}.`);
}

function customEntries(session: AgentSession, customType: string): unknown[] {
  return session.sessionManager
    .getBranch()
    .flatMap((entry) =>
      entry.type === "custom" && entry.customType === customType ? [entry.data] : [],
    );
}

function assistantStopReasons(session: AgentSession): unknown[] {
  return session.sessionManager
    .getBranch()
    .flatMap((entry) =>
      entry.type === "message" && entry.message.role === "assistant"
        ? [entry.message.stopReason]
        : [],
    );
}

const leadsWithBlock = (request: SentRequest | undefined): boolean =>
  JSON.stringify(objects(request?.body["messages"])[0]) ===
  JSON.stringify({ role: "assistant", content: [block] });

/** A persisted session with a native checkpoint, closed again. Returns its file. */
async function compactedSession(context: Fixture, provider = "anthropic"): Promise<string> {
  const manager = SessionManager.create(context.cwd, context.sessionDir);
  const file = manager.getSessionFile();
  assert.ok(file);
  const session = await openSession(context, { sessionManager: manager, provider });
  await bind(context, session);
  await session.prompt("Remember the synthetic project Lantern.");
  await session.compact();
  assert.ok(activeCheckpoint(manager.getBranch()));
  session.dispose();
  context.requests.length = 0;
  context.setup.done = false;
  return file;
}

for (const provider of ["anthropic", SECOND_PROVIDER]) {
  for (const keepRecentTokens of [0, 1]) {
    test(`a prompt sent while session start runs replays the checkpoint and records its request (${provider}, keepRecentTokens=${keepRecentTokens})`, async (t) => {
      const context = await fixture(t, { enabled: true, keepRecentTokens });
      const file = await compactedSession(context, provider);
      const { hold, extension } = slowSessionStart();
      const session = await openSession(context, {
        slow: extension,
        sessionManager: SessionManager.open(file, context.sessionDir),
        provider,
      });
      t.after(() => session.dispose());
      const bound = bind(context, session);
      await hold.started;
      await session.prompt("Continue.", { expandPromptTemplates: false });
      assert.equal(context.setup.done, false, "the turn ran before this extension's setup");
      hold.release();
      await bound;

      assert.equal(context.requests.length, 1);
      assert.equal(context.requests[0]?.afterSetup, false);
      assert.ok(leadsWithBlock(context.requests[0]), "the turn replays the signed block");
      assert.match(JSON.stringify(context.requests[0]?.body), /Continue\./);
      assert.equal(
        JSON.stringify(context.requests[0]?.body).includes("Remember the synthetic"),
        false,
      );
      assert.ok(customEntries(session, TEMPLATE_TYPE).length > 0);
      assert.equal(customEntries(session, REQUEST_TYPE).length, 2, "both turns are recorded");

      // After setup, compaction builds on the turn recorded in the window.
      await session.prompt("Another turn after setup.", { expandPromptTemplates: false });
      await session.compact();
      const summary = context.requests.at(-1);
      assert.ok(summary?.body["compaction"]);
      assert.equal(summary.afterSetup, true);
      assert.equal(
        Boolean(activeCheckpoint(session.sessionManager.getBranch())?.retained),
        keepRecentTokens > 0,
      );
      assert.deepEqual(assistantStopReasons(session), ["stop", "stop", "stop"]);
      assert.deepEqual(context.extensionErrors, []);
      assert.deepEqual(
        context.notices.filter((notice) => notice.startsWith("error")),
        [],
      );
    });
  }
}

test("a user message another extension sends during session start replays the checkpoint", async (t) => {
  const context = await fixture(t, { enabled: true });
  const file = await compactedSession(context);
  const { hold, extension } = slowSessionStart("Continue.");
  const session = await openSession(context, {
    slow: extension,
    sessionManager: SessionManager.open(file, context.sessionDir),
  });
  t.after(() => session.dispose());
  const bound = bind(context, session);
  await hold.started;
  await waitFor(
    () => assistantStopReasons(session).length === 2,
    "the extension's message is answered",
  );
  assert.equal(context.setup.done, false, "the turn ran before this extension's setup");
  hold.release();
  await bound;
  await session.waitForIdle();

  assert.equal(context.requests.length, 1);
  assert.ok(leadsWithBlock(context.requests[0]), "the turn replays the signed block");
  assert.equal(customEntries(session, REQUEST_TYPE).length, 2, "both turns are recorded");
  assert.deepEqual(context.extensionErrors, []);
});

test("compaction before the first prompt of a resumed session uses its session settings", async (t) => {
  // The configuration file turns native compaction off. The session turned it on.
  const context = await fixture(t, { enabled: false });
  const earlier = SessionManager.create(context.cwd, context.sessionDir);
  const file = earlier.getSessionFile();
  assert.ok(file);
  earlier.appendCustomEntry(
    SESSION_SETTINGS_TYPE,
    sessionSettingsEntry(earlier.getSessionId(), { enabled: true }, { changes: {} }, {}),
  );
  const first = await openSession(context, { sessionManager: earlier });
  await bind(context, first);
  const model = context.modelRuntime.getModel("anthropic", MODEL_ID);
  assert.ok(model);
  // The last reply filled the context window, so Pi compacts before the next prompt's run.
  context.usage.inputTokens = model.contextWindow - 1_000;
  await first.prompt("Remember the synthetic project Lantern.", { expandPromptTemplates: false });
  first.dispose();
  context.usage.inputTokens = 100;
  context.requests.length = 0;
  context.setup.done = false;

  const { hold, extension } = slowSessionStart();
  const session = await openSession(context, {
    slow: extension,
    compaction: true,
    sessionManager: SessionManager.open(file, context.sessionDir),
  });
  t.after(() => session.dispose());
  const bound = bind(context, session);
  await hold.started;
  await session.prompt("Continue.", { expandPromptTemplates: false });
  assert.equal(
    context.setup.done,
    false,
    "compaction and the turn ran before this extension's setup",
  );
  hold.release();
  await bound;

  assert.deepEqual(
    context.requests.map((request) => [Boolean(request.body["compaction"]), request.afterSetup]),
    [
      [true, false],
      [false, false],
    ],
  );
  assert.ok(activeCheckpoint(session.sessionManager.getBranch()), "the compaction is native");
  assert.ok(leadsWithBlock(context.requests[1]), "the turn replays the new signed block");
  assert.deepEqual(context.extensionErrors, []);
  assert.deepEqual(
    context.notices.filter((notice) => notice.startsWith("error")),
    [],
  );
});

test("a shell command and a prompt during session start keep the prompt leading", async (t) => {
  const context = await fixture(t, { enabled: true });
  const { hold, extension } = slowSessionStart();
  const session = await openSession(context, {
    slow: extension,
    sessionManager: SessionManager.create(context.cwd, context.sessionDir),
  });
  t.after(() => session.dispose());
  const bound = bind(context, session);
  await hold.started;
  session.recordBashResult("printf Lantern", {
    output: "Synthetic shell output: project Lantern.\n",
    exitCode: 0,
    cancelled: false,
    truncated: false,
  });
  await session.prompt("Remember the synthetic project Lantern.", { expandPromptTemplates: false });
  assert.equal(context.setup.done, false, "the turn ran before this extension's setup");
  hold.release();
  await bound;
  await session.prompt("Continue.", { expandPromptTemplates: false });

  const [first, second] = context.requests;
  assert.ok(first && second);
  assert.equal(first.afterSetup, false);
  assert.equal(second.afterSetup, true);
  assert.match(JSON.stringify(first.body["system"]), /Synthetic system/);
  assert.match(JSON.stringify(objects(first.body["messages"])[0]), /Synthetic shell output/);
  assert.deepEqual(second.body["system"], first.body["system"]);
  assert.equal(customEntries(session, PROMPT_FIRST_TYPE).length, 1);
  assert.deepEqual(context.extensionErrors, []);
});

test("a new session replays nothing from the previous session at start", async (t) => {
  const context = await fixture(t, { enabled: true });
  const model = context.modelRuntime.getModel("anthropic", MODEL_ID);
  assert.ok(model);
  const holds: Hold[] = [];
  const runtime = await createAgentSessionRuntime(
    async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
      const { hold, extension } = slowSessionStart();
      holds.push(hold);
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        modelRuntime: context.modelRuntime,
        settingsManager: settings(false),
        resourceLoaderOptions: {
          extensionFactories: extensions(context, extension),
          ...resourceOptions,
        },
      });
      return {
        ...(await createAgentSessionFromServices({
          services,
          sessionManager,
          ...(sessionStartEvent ? { sessionStartEvent } : {}),
          model,
          thinkingLevel: "off",
          noTools: "all",
        })),
        services,
        diagnostics: services.diagnostics,
      };
    },
    {
      cwd: context.cwd,
      agentDir: context.agentDir,
      sessionManager: SessionManager.create(context.cwd, context.sessionDir),
    },
  );
  t.after(() => runtime.dispose());

  // The first session starts without a turn in the window, then compacts.
  holds[0]?.release();
  await bind(context, runtime.session);
  await runtime.session.prompt("Remember the synthetic project Lantern.");
  await runtime.session.compact();
  assert.ok(activeCheckpoint(runtime.session.sessionManager.getBranch()));
  context.requests.length = 0;
  context.setup.done = false;

  await runtime.newSession();
  const hold = holds[1];
  assert.ok(hold, "the new session loads the extensions again");
  const session = runtime.session;
  const bound = bind(context, session);
  await hold.started;
  await session.prompt("A new task.", { expandPromptTemplates: false });
  hold.release();
  await bound;

  assert.equal(context.requests.length, 1);
  assert.equal(context.requests[0]?.afterSetup, false);
  assert.equal(JSON.stringify(context.requests[0]?.body).includes("test-signature"), false);
  assert.equal(customEntries(session, REQUEST_TYPE).length, 1);
  assert.deepEqual(context.extensionErrors, []);
});
