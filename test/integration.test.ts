import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession,
  createCodemodeExtension,
  defineTool,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore, type Message } from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import {
  registerCompatibility,
  activeCheckpoint,
  activeTemplate,
  hiddenTools,
  withoutHiddenTools,
} from "../extensions/anthropic-compat/runtime.ts";
import { object, objects, type JsonObject } from "../extensions/anthropic-compat/json.ts";
import {
  COMPACTION_CANCELLED_CHANNEL,
  TEMPLATE_TYPE,
} from "../extensions/anthropic-compat/protocol.ts";
import {
  REQUEST_TYPE,
  bindingTemplate,
  fingerprint,
  messageHash,
} from "../extensions/anthropic-compat/tail.ts";
import { PROMPT_FIRST_TYPE } from "../extensions/anthropic-compat/prompt-order.ts";
import { block, model, summaryResponse, textResponse } from "./support/fixtures.ts";
import { SESSION_SETTINGS_TYPE } from "../extensions/anthropic-compat/settings.ts";
import { sessionSettingsEntry } from "../extensions/settings-session.ts";

const execute = async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} });
const reportTool = defineTool({
  name: "report",
  label: "Report",
  description: "Report a value.",
  parameters: Type.Object({ value: Type.String() }),
  execute,
});
// Anthropic rejects strict tool sets above its limits. Pi then retries with this tool non-strict.
const strictTool = defineTool({
  name: "strict_report",
  label: "Strict report",
  description: "Report a value with strict arguments.",
  parameters: Type.Object({ value: Type.String() }, { additionalProperties: false }),
  constrainedSampling: { type: "json_schema", strict: "prefer" },
  execute,
});
const strictToolLimit = () =>
  Response.json(
    {
      type: "error",
      error: {
        type: "invalid_request_error",
        message: "Too many strict tools (21). The maximum number of strict tools supported is 20",
      },
    },
    { status: 400 },
  );
const hasStrictTool = (body: JsonObject) =>
  body["tools"] !== undefined && objects(body["tools"]).some((tool) => tool["strict"] === true);

const handoffTool = defineTool({
  name: "handoff",
  label: "Handoff",
  description: "Hand off the session.",
  parameters: Type.Object({ goal: Type.String() }),
  exposure: "model-only",
  execute,
});

async function setup(
  t: TestContext,
  options: {
    automatic?: boolean;
    fail?: boolean;
    enabled?: boolean;
    persistent?: boolean;
    keepRecentTokens?: number;
    /** Write this `summaryInstructions` value to the configuration file. */
    summaryInstructions?: string;
    managed?: boolean;
    modelId?: "claude-opus-5-5" | "claude-haiku-5-5";
    /** Replace the serialized system prompt at the payload boundary. Default: true. */
    patchSystem?: boolean;
    /** Activate Pi codemode in this mode next to a direct and a model-only tool. */
    codemode?: "on" | "only";
    /**
     * Offer a strict-preferred tool and reject requests that send it strict: every request, or
     * only summary requests.
     */
    strictLimit?: boolean | "compaction";
    /** Offer these tools instead of none. */
    customTools?: ToolDefinition[];
    /** The signed block the summary returns. Default: the fixture block. */
    summaryBlock?: JsonObject;
    /** Answer this many summary requests with Anthropic's transient compaction failure. */
    unavailableSummaries?: number;
    /** Answer this many agent-turn requests with HTTP 529 `overloaded_error`. */
    overloadedTurns?: number;
    /** Pi's provider-level retries per request. Default: 0. */
    providerRetries?: number;
    /** Collect extension notifications. */
    notices?: string[];
    /** Collect the payloads published on the compaction-cancelled channel. */
    cancellations?: unknown[];
    /**
     * Let Pi continue Anthropic message threads. A continuation sends only the new messages,
     * without `system` and `tools`, so tests that inspect complete request bodies keep it off.
     */
    threads?: boolean;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "anthropic-integration-"));
  const agentDir = join(root, "agent");
  await mkdir(agentDir);
  await writeFile(
    join(agentDir, "pi-anthropic-compat.json"),
    JSON.stringify({
      enabled: options.enabled ?? true,
      keepRecentTokens: options.keepRecentTokens ?? 0,
      summaryInstructions: options.summaryInstructions,
    }),
  );
  const original = process.env["PI_CODING_AGENT_DIR"];
  process.env["PI_CODING_AGENT_DIR"] = agentDir;
  t.after(() => {
    if (original === undefined) delete process.env["PI_CODING_AGENT_DIR"];
    else process.env["PI_CODING_AGENT_DIR"] = original;
  });
  const requests: JsonObject[] = [];
  let unavailable = 0;
  let overloaded = 0;
  let ordinary = 0;
  let contextWindow = model.contextWindow;
  let onSummary: (() => void) | undefined;
  let system = "Patched synthetic system.";
  let section: string | undefined;
  const selected = options.modelId
    ? getModel("anthropic", options.modelId)
    : options.managed
      ? { ...model, id: "claude-fable-5-1" }
      : model;
  assert.ok(selected);
  // Pi refreshes the session model from its registry, so the override goes through models.json.
  const modelsPath = join(agentDir, "models.json");
  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: { anthropic: { compat: { supportsMessageThreads: options.threads ?? false } } },
    }),
  );
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(new URL(request.url).origin, "https://api.anthropic.com");
    if (request.method === "GET") {
      return Response.json({ capabilities: { compaction: { summarize: { supported: true } } } });
    }
    const body = object(await request.json());
    requests.push(body);
    if (
      hasStrictTool(body) &&
      (options.strictLimit === true || (options.strictLimit === "compaction" && body["compaction"]))
    ) {
      return strictToolLimit();
    }
    if (body["compaction"]) {
      onSummary?.();
      if ((options.unavailableSummaries ?? 0) > unavailable) {
        unavailable++;
        return Response.json(
          {
            type: "error",
            error: {
              type: "overloaded_error",
              message: "Overloaded",
              details: { error_code: "compaction_unavailable" },
            },
          },
          // A zero server delay keeps the test fast.
          { status: 529, headers: { "retry-after": "0" } },
        );
      }
      if (options.fail)
        return Response.json({
          ...summaryResponse(selected.id),
          content: [],
          stop_reason: "max_tokens",
        });
      return Response.json({
        ...summaryResponse(selected.id),
        content: [options.summaryBlock ?? block],
      });
    }
    if ((options.overloadedTurns ?? 0) > overloaded) {
      overloaded++;
      return Response.json(
        { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
        { status: 529, headers: { "retry-after": "0" } },
      );
    }
    ordinary++;
    return textResponse(
      options.automatic && ordinary === 1 ? contextWindow - 1024 : 100,
      selected.id,
      options.managed,
    );
  };
  t.mock.method(globalThis, "fetch", fetcher);
  const manager = options.persistent
    ? SessionManager.create(root, join(root, "sessions"))
    : SessionManager.inMemory(root);
  const create = async (sessionManager = manager) => {
    const runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath,
      modelsStorePath: join(agentDir, "models-store.json"),
      allowModelNetwork: false,
    });
    await runtime.setRuntimeApiKey("anthropic", "test-only");
    const settings = SettingsManager.inMemory({
      compaction: {
        enabled: options.automatic ?? false,
        keepRecentTokens: 1,
        reserveTokens: 16384,
      },
      retry: { enabled: false, provider: { maxRetries: options.providerRetries ?? 0 } },
      ...(options.codemode ? { codemode: { mode: options.codemode } } : {}),
    });
    const loader = new DefaultResourceLoader({
      cwd: root,
      agentDir,
      settingsManager: settings,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => "Synthetic system before patch.",
      extensionFactories: [
        (pi) => registerCompatibility(pi, fetcher),
        // Another extension, such as pi-compact-assistant, reads cancellation reasons.
        (pi) =>
          pi.events.on(COMPACTION_CANCELLED_CHANNEL, (data) => {
            options.cancellations?.push(data);
          }),
        // A later-loaded system-prompt transformer must remain effective.
        (pi) =>
          pi.on("before_provider_request", (event) =>
            options.patchSystem === false
              ? undefined
              : { ...object(event.payload), system: [{ type: "text", text: system }] },
          ),
        // Structured prompt changes persist as later transcript system messages.
        (pi) =>
          pi.on("before_agent_start", (event) => {
            if (section !== undefined) event.systemPromptOptions.sections["fixture"] = section;
          }),
        ...(options.codemode ? [createCodemodeExtension()] : []),
      ],
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    const { session } = await createAgentSession({
      cwd: root,
      agentDir,
      modelRuntime: runtime,
      model: selected,
      thinkingLevel: options.managed ? "low" : "off",
      sessionManager,
      settingsManager: settings,
      resourceLoader: loader,
      ...(options.codemode
        ? { noTools: "builtin" as const, customTools: [reportTool, handoffTool] }
        : options.strictLimit
          ? { noTools: "builtin" as const, customTools: [strictTool] }
          : options.customTools
            ? { noTools: "builtin" as const, customTools: options.customTools }
            : { noTools: "all" as const }),
    });
    const notices = options.notices;
    await session.bindExtensions(
      notices
        ? {
            uiContext: {
              ...session.extensionRunner.getUIContext(),
              notify: (message, level) => {
                notices.push(`${level}: ${message}`);
              },
            },
          }
        : {},
    );
    if (options.codemode) session.setActiveToolsByName(["report", "handoff", "codemode"]);
    if (options.strictLimit) session.setActiveToolsByName(["strict_report"]);
    contextWindow = session.model?.contextWindow ?? model.contextWindow;
    t.after(() => session.dispose());
    return session;
  };
  const session = await create();
  return {
    session,
    configFile: join(agentDir, "pi-anthropic-compat.json"),
    manager,
    requests,
    create,
    setSystem: (value: string) => {
      system = value;
    },
    setSection: (value: string) => {
      section = value;
    },
    interrupt: (callback: () => void) => {
      onSummary = callback;
    },
  };
}

test("native compaction restores session configuration before requests after reload and resume", async (t) => {
  const { session, manager, create, requests } = await setup(t, {
    enabled: false,
    persistent: true,
  });
  await session.prompt("Remember the synthetic project Lantern.");
  manager.appendCustomEntry(
    SESSION_SETTINGS_TYPE,
    sessionSettingsEntry(manager.getSessionId(), { enabled: true }, { changes: {} }, {}),
  );
  await session.reload();
  await session.compact();
  assert.ok(requests.at(-1)?.["compaction"]);
  const file = manager.getSessionFile();
  assert.ok(file);
  const resumed = await create(SessionManager.open(file));
  await resumed.prompt("Continue after resume.");
  await resumed.compact();
  assert.ok(requests.at(-1)?.["compaction"]);
});

test("configured summary instructions replace the default guidance and precede /compact guidance", async (t) => {
  const { session, requests } = await setup(t, {
    summaryInstructions: "Keep each task's wording and priority.",
  });
  await session.prompt("Remember the synthetic project Lantern.");
  await session.compact("Name the project.");
  const summary = requests.findLast((request) => request["compaction"]);
  assert.deepEqual(summary?.["compaction"], {
    type: "summarize",
    instructions: [
      "Keep each task's wording and priority.",
      "Do not call tools. Respond with text only.",
      "Name the project.",
    ].join("\n\n"),
  });
});

test("tree navigation retains active session configuration instead of reloading files", async (t) => {
  const { session, manager, requests, configFile } = await setup(t);
  await session.prompt("Remember the synthetic project Lantern.");
  const user = manager
    .getBranch()
    .find((entry) => entry.type === "message" && entry.message.role === "user");
  assert.ok(user);
  await writeFile(configFile, JSON.stringify({ enabled: false }));
  await session.navigateTree(user.id);
  await session.prompt("Continue on this branch.");
  const result = await session.compact();
  assert.equal(result.summary, block["content"]);
  assert.ok(requests.some((request) => request["compaction"]));
});

test("real Pi session compacts, replays exactly one native block, and retains original history", async (t) => {
  const { session, manager, requests } = await setup(t);
  await session.prompt("Remember the synthetic project Lantern.");
  assert.ok(activeTemplate(manager.getBranch(), model.id));
  const oldMessages = manager.getEntries().filter((entry) => entry.type === "message").length;
  const result = await session.compact("Preserve the project name.");
  assert.equal(result.summary, block["content"]);
  assert.equal(result.usage?.input, 194);
  // Pi 0.86 leads the compacted context with its prompt and tool snapshot.
  assert.deepEqual(
    session.messages.map((message) => message.role),
    ["system", "compactionSummary"],
  );
  assert.equal(
    manager.getEntries().filter((entry) => entry.type === "message").length,
    oldMessages,
  );
  const summaryRequest = requests.find((request) => request["compaction"]);
  assert.ok(summaryRequest);
  assert.deepEqual(summaryRequest["system"], [{ type: "text", text: "Patched synthetic system." }]);
  assert.match(JSON.stringify(summaryRequest["messages"]), /Lantern/);
  await session.prompt("Continue.");
  const latest = requests.at(-1);
  assert.ok(latest);
  const messages = objects(latest["messages"]);
  assert.deepEqual(messages[0], { role: "assistant", content: [block] });
  assert.equal(JSON.stringify(messages).includes("Remember the synthetic project"), false);
  assert.equal(
    JSON.stringify(messages).includes("The conversation history before this point"),
    false,
  );
  await session.compact();
  const repeated = requests.at(-1);
  assert.ok(repeated);
  assert.deepEqual(objects(repeated["messages"])[0], { role: "assistant", content: [block] });
});

for (const modelId of ["claude-opus-5-5", "claude-haiku-5-5"] as const) {
  for (const keepRecentTokens of [0, 1]) {
    test(`${modelId} compacts and replays with keepRecentTokens=${keepRecentTokens}`, async (t) => {
      const { session, manager, requests } = await setup(t, {
        modelId,
        managed: true,
        keepRecentTokens,
      });
      await session.prompt("Remember the synthetic project Lantern.");
      await session.compact();
      const saved = activeCheckpoint(manager.getBranch());
      assert.equal(saved?.model, modelId);
      assert.equal(Boolean(saved?.retained), keepRecentTokens > 0);
      await session.prompt("Continue.");
      const latest = requests.at(-1);
      assert.ok(latest);
      assert.equal(latest["model"], modelId);
      assert.deepEqual(objects(latest["messages"])[0], {
        role: "assistant",
        content: [block],
      });
      if (saved?.retained) {
        assert.deepEqual(
          objects(latest["messages"]).slice(1, 1 + saved.retained.messages.length),
          saved.retained.messages,
        );
      }
    });
  }
}

test("native replay and manual compaction survive extension reload and branch navigation", async (t) => {
  const { session, manager, requests, create } = await setup(t, { persistent: true });
  await session.prompt("Original branch facts.");
  const before = manager.getLeafId();
  assert.ok(before);
  await session.compact();
  await session.prompt("A new turn before restart.");
  const file = manager.getSessionFile();
  assert.ok(file);
  session.dispose();
  const restored = SessionManager.open(file);
  const resumed = await create(restored);
  await resumed.compact();
  await resumed.prompt("Resumed.");
  const replayed = requests.at(-1);
  assert.ok(replayed);
  assert.deepEqual(objects(replayed["messages"])[0], { role: "assistant", content: [block] });
  await resumed.compact();
  await resumed.navigateTree(before, { summarize: false });
  assert.equal(activeCheckpoint(restored.getBranch()), undefined);
  await resumed.prompt("Different branch.");
  assert.equal(JSON.stringify(requests.at(-1)).includes("test-signature"), false);
});

test("aborted native compaction preserves the original session", async (t) => {
  const { session, manager, interrupt } = await setup(t);
  await session.prompt("Keep facts after abort.");
  const leaf = manager.getLeafId();
  interrupt(() => session.abortCompaction());
  await assert.rejects(session.compact(), /cancelled/i);
  assert.equal(manager.getLeafId(), leaf);
  assert.equal(activeCheckpoint(manager.getBranch()), undefined);
});

test("concurrent session changes invalidate an in-flight summary without overwriting them", async (t) => {
  const { session, manager, interrupt } = await setup(t);
  await session.prompt("Keep original branch.");
  interrupt(() => {
    manager.appendCustomEntry("concurrent-fixture", { preserved: true });
  });
  await assert.rejects(session.compact(), /cancelled/i);
  assert.equal(manager.getLeafEntry()?.type, "custom");
  assert.equal(activeCheckpoint(manager.getBranch()), undefined);
});

test("native failure cancels compaction without losing history or falling back", async (t) => {
  const { session, manager, requests } = await setup(t, { fail: true });
  await session.prompt("Keep these facts.");
  const leaf = manager.getLeafId();
  await assert.rejects(session.compact(), /cancelled/i);
  assert.equal(manager.getLeafId(), leaf);
  assert.equal(activeCheckpoint(manager.getBranch()), undefined);
  assert.equal(requests.length, 2);
});

test("a cancelled compaction publishes its reason for other extensions", async (t) => {
  const cancellations: unknown[] = [];
  const { session } = await setup(t, { fail: true, cancellations });
  await session.prompt("Keep these facts.");
  // Pi reports only that the compaction was cancelled.
  await assert.rejects(session.compact(), { message: "Compaction cancelled" });
  assert.deepEqual(cancellations, [
    {
      source: "pi-anthropic-compat",
      reason: "Native compaction produced no summary (max_tokens). History was preserved.",
    },
  ]);
});

test("a successful compaction publishes no cancellation", async (t) => {
  const cancellations: unknown[] = [];
  const { session } = await setup(t, { cancellations });
  await session.prompt("Keep these facts.");
  await session.compact();
  assert.deepEqual(cancellations, []);
});

test("a transient compaction failure is retried with a warning", async (t) => {
  const notices: string[] = [];
  const { session, manager, requests } = await setup(t, { unavailableSummaries: 2, notices });
  await session.prompt("Remember the synthetic project Lantern.");
  const result = await session.compact();
  assert.equal(result.summary, block["content"]);
  assert.ok(activeCheckpoint(manager.getBranch()));
  const summaries = requests.filter((request) => request["compaction"]);
  assert.equal(summaries.length, 3);
  assert.equal(new Set(summaries.map((request) => JSON.stringify(request))).size, 1);
  assert.deepEqual(notices, [
    "warning: Native compaction failed (HTTP 529 overloaded_error, compaction_unavailable). Retrying in 0 s, attempt 1 of 3.",
    "warning: Native compaction failed (HTTP 529 overloaded_error, compaction_unavailable). Retrying in 0 s, attempt 2 of 3.",
  ]);
});

const removedReport: JsonObject = {
  ...block,
  tool_changes: [{ type: "tool_removal", tool: { type: "tool_reference", name: "report" } }],
};

/** The `report` declarations in a request's top-level tools. */
function reportDeclarations(request: JsonObject | undefined): JsonObject[] {
  return objects(request?.["tools"]).filter((tool) => tool["name"] === "report");
}

test("replay restates a tool the signed block removes after Pi withdrew it", async (t) => {
  const { session, manager, requests } = await setup(t, {
    codemode: "on",
    modelId: "claude-opus-5-5",
    managed: true,
    summaryBlock: removedReport,
  });
  await session.prompt("Remember the synthetic project Lantern.");
  session.setActiveToolsByName(["handoff", "codemode"]);
  await session.prompt("Remember the synthetic city Harbor.");
  await session.compact();
  const saved = activeCheckpoint(manager.getBranch());
  assert.deepEqual(
    saved?.tools?.map((tool) => tool["name"]),
    ["report"],
  );
  await session.prompt("Continue.");
  const latest = requests.at(-1);
  assert.deepEqual(objects(latest?.["messages"])[0], {
    role: "assistant",
    content: [removedReport],
  });
  const declarations = reportDeclarations(latest);
  assert.equal(declarations.length, 1);
  assert.equal(declarations[0]?.["cache_control"], undefined);
  const last = session.messages.at(-1);
  assert.ok(last?.role === "assistant" && last.stopReason === "stop");
});

test("replay restates removed tools for checkpoints that recorded no definitions", async (t) => {
  const { session, manager, requests, create } = await setup(t, {
    codemode: "on",
    modelId: "claude-opus-5-5",
    managed: true,
    persistent: true,
    summaryBlock: removedReport,
  });
  await session.prompt("Remember the synthetic project Lantern.");
  session.setActiveToolsByName(["handoff", "codemode"]);
  await session.prompt("Remember the synthetic city Harbor.");
  await session.compact();
  const file = manager.getSessionFile();
  assert.ok(file);
  session.dispose();
  // Version 0.0.14 wrote the same checkpoint without tool definitions.
  const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
  await writeFile(
    file,
    `${lines
      .map((line) => {
        const entry = object(JSON.parse(line));
        if (entry["type"] !== "compaction") return line;
        const { tools: _tools, ...details } = object(entry["details"]);
        return JSON.stringify({ ...entry, details });
      })
      .join("\n")}\n`,
  );
  const restored = SessionManager.open(file);
  const compaction = restored.getBranch().find((entry) => entry.type === "compaction");
  assert.equal(compaction?.type === "compaction" && "tools" in object(compaction.details), false);
  const resumed = await create(restored);
  await resumed.prompt("Continue after resume.");
  const declarations = reportDeclarations(requests.at(-1));
  assert.equal(declarations.length, 1);
  assert.equal(declarations[0]?.["cache_control"], undefined);
});

for (const keepRecentTokens of [0, 1]) {
  test(`an interrupted tool call does not block compaction with keepRecentTokens=${keepRecentTokens}`, async (t) => {
    const { session, manager, requests, create } = await setup(t, {
      keepRecentTokens,
      managed: true,
      persistent: true,
    });
    await session.prompt("Remember the synthetic project Lantern.");
    // The user interrupted a response while it streamed a tool call. Pi saves it without a result
    // and never sends it again.
    manager.appendMessage({
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: "claude-fable-5-1",
      stopReason: "aborted",
      errorMessage: "Operation aborted",
      timestamp: Date.now(),
      content: [
        { type: "toolCall", id: "interrupted-call", name: "bash", arguments: { command: "true" } },
      ],
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    const file = manager.getSessionFile();
    assert.ok(file);
    session.dispose();
    const restored = SessionManager.open(file);
    const resumed = await create(restored);
    await resumed.prompt("Continue after the interruption.");
    await resumed.compact();
    const saved = activeCheckpoint(restored.getBranch());
    assert.ok(saved);
    assert.equal(Boolean(saved.retained), keepRecentTokens > 0);
    const summary = requests.find((request) => request["compaction"]);
    assert.ok(summary);
    assert.equal(JSON.stringify(summary).includes("interrupted-call"), false);
    await resumed.prompt("Continue after compaction.");
    const latest = requests.at(-1);
    assert.ok(latest);
    assert.deepEqual(objects(latest["messages"])[0], { role: "assistant", content: [block] });
  });
}

test("a turn Pi retries without strict tools records only the accepted request", async (t) => {
  const { session, manager, requests } = await setup(t, {
    modelId: "claude-opus-5-5",
    managed: true,
    strictLimit: true,
  });
  await session.prompt("Remember the synthetic project Lantern.");
  await session.prompt("Continue.");
  // Pi remembers the rejection and sends the next turn non-strict without another attempt.
  assert.deepEqual(requests.map(hasStrictTool), [true, false, false]);
  const custom = (type: string) =>
    manager.getEntries().filter((entry) => entry.type === "custom" && entry.customType === type);
  assert.equal(custom(TEMPLATE_TYPE).length, 1);
  const boundaries = custom(REQUEST_TYPE);
  assert.equal(boundaries.length, 2);
  for (const [index, entry] of boundaries.entries()) {
    assert.ok(entry.type === "custom");
    const accepted = requests[index + 1];
    assert.ok(accepted);
    assert.equal(object(entry.data)["templateHash"], fingerprint(bindingTemplate(accepted)));
  }
  assert.equal(
    hasStrictTool(object(activeTemplate(manager.getBranch(), "claude-opus-5-5"))),
    false,
  );
});

test("a request Anthropic rejects records no template or request boundary", async (t) => {
  const { session, manager, requests } = await setup(t, {
    modelId: "claude-opus-5-5",
    managed: true,
    overloadedTurns: 1,
  });
  const custom = (type: string) =>
    manager.getEntries().filter((entry) => entry.type === "custom" && entry.customType === type);
  await session.prompt("Remember the synthetic project Lantern.");
  const failed = session.messages.at(-1);
  assert.ok(failed?.role === "assistant" && failed.stopReason === "error");
  assert.equal(requests.length, 1);
  assert.equal(custom(TEMPLATE_TYPE).length, 0);
  assert.equal(custom(REQUEST_TYPE).length, 0);
  await session.prompt("Continue.");
  assert.equal(requests.length, 2);
  assert.equal(custom(TEMPLATE_TYPE).length, 1);
  assert.equal(custom(REQUEST_TYPE).length, 1);
});

test("a request Pi retries after an overloaded response records its boundary once", async (t) => {
  const { session, manager, requests } = await setup(t, {
    modelId: "claude-opus-5-5",
    managed: true,
    overloadedTurns: 1,
    providerRetries: 1,
  });
  await session.prompt("Remember the synthetic project Lantern.");
  const last = session.messages.at(-1);
  assert.ok(last?.role === "assistant" && last.stopReason === "stop");
  assert.equal(requests.length, 2);
  const custom = (type: string) =>
    manager.getEntries().filter((entry) => entry.type === "custom" && entry.customType === type);
  assert.equal(custom(TEMPLATE_TYPE).length, 1);
  const boundaries = custom(REQUEST_TYPE);
  assert.equal(boundaries.length, 1);
  const [boundary] = boundaries;
  assert.ok(boundary?.type === "custom");
  const accepted = requests[1];
  assert.ok(accepted);
  assert.equal(object(boundary.data)["templateHash"], fingerprint(bindingTemplate(accepted)));
});

for (const keepRecentTokens of [0, 1]) {
  test(`compaction after Pi's strict retry sends tools non-strict and summarizes the full history (keepRecentTokens=${keepRecentTokens})`, async (t) => {
    const { session, manager, requests } = await setup(t, {
      modelId: "claude-opus-5-5",
      managed: true,
      strictLimit: true,
      keepRecentTokens,
    });
    await session.prompt("Remember the synthetic project Lantern.");
    const result = await session.compact();
    assert.equal(result.summary, block["content"]);
    // The latest turn needed Pi's retry, so the summary request starts non-strict.
    const summaries = requests.filter((request) => request["compaction"]);
    assert.deepEqual(summaries.map(hasStrictTool), [false]);
    const saved = activeCheckpoint(manager.getBranch());
    assert.equal(saved?.model, "claude-opus-5-5");
    assert.equal(saved?.retained, undefined);
    await session.prompt("Continue.");
    const latest = requests.at(-1);
    assert.ok(latest);
    assert.equal(hasStrictTool(latest), false);
    assert.deepEqual(objects(latest["messages"])[0], { role: "assistant", content: [block] });
  });

  test(`a summary request over the strict limit retries non-strict over the full history (keepRecentTokens=${keepRecentTokens})`, async (t) => {
    const { session, manager, requests } = await setup(t, {
      modelId: "claude-opus-5-5",
      managed: true,
      strictLimit: "compaction",
      keepRecentTokens,
    });
    await session.prompt("Remember the synthetic project Lantern.");
    const result = await session.compact();
    assert.equal(result.summary, block["content"]);
    const summaries = requests.filter((request) => request["compaction"]);
    assert.deepEqual(summaries.map(hasStrictTool), [true, false]);
    // The retry summarizes every message, including the range retention would have kept.
    const [first, retry] = summaries.map((request) => objects(request["messages"]).length);
    assert.ok(first !== undefined && retry !== undefined);
    if (keepRecentTokens > 0) assert.ok(first < retry);
    else assert.equal(first, retry);
    const saved = activeCheckpoint(manager.getBranch());
    assert.equal(saved?.model, "claude-opus-5-5");
    assert.equal(saved?.retained, undefined);
  });
}

for (const keepRecentTokens of [0, 1]) {
  test(`compaction turns after Pi's remembered strict downgrade send tools non-strict (keepRecentTokens=${keepRecentTokens})`, async (t) => {
    const notices: string[] = [];
    const { session, manager, requests } = await setup(t, {
      modelId: "claude-opus-5-5",
      managed: true,
      strictLimit: true,
      keepRecentTokens,
      notices,
    });
    await session.prompt("Remember the synthetic project Lantern.");
    // The latest turn is sent non-strict at once, so it carries no fallback diagnostic.
    await session.prompt("Remember the synthetic city Harbor.");
    const last = session.messages.at(-1);
    assert.ok(last?.role === "assistant" && last.stopReason === "stop");
    assert.equal(
      (last.diagnostics ?? []).some(
        (diagnostic) => diagnostic.type === "anthropic_strict_tools_fallback",
      ),
      false,
    );
    const result = await session.compact();
    assert.equal(result.summary, block["content"]);
    const summaries = requests.filter((request) => request["compaction"]);
    assert.deepEqual(summaries.map(hasStrictTool), [false]);
    const saved = activeCheckpoint(manager.getBranch());
    assert.equal(saved?.retained, undefined);
    assert.deepEqual(
      notices,
      keepRecentTokens > 0
        ? [
            "warning: Anthropic rejects this session's strict tool set, so native compaction summarized the full history instead of retaining recent messages.",
          ]
        : [],
    );
  });
}

test("turns continue message threads until a signed checkpoint, then go complete", async (t) => {
  const { session, manager, requests } = await setup(t, {
    modelId: "claude-opus-5-5",
    managed: true,
    keepRecentTokens: 1,
    threads: true,
  });
  await session.prompt("Older facts.");
  await session.prompt("Recent facts.");
  const [first, second] = requests;
  assert.ok(first && second);
  assert.equal(object(first["thread"])["type"], "create");
  // A continuation omits the prompt and tools; the extension records the complete request.
  assert.equal(object(second["thread"])["type"], "continue");
  assert.equal(second["system"], undefined);
  assert.equal(second["tools"], undefined);
  assert.ok(activeTemplate(manager.getBranch(), "claude-opus-5-5")?.["system"]);
  await session.compact();
  const summary = requests.at(-1);
  assert.ok(summary?.["compaction"]);
  assert.equal(summary["thread"], undefined);
  assert.ok(summary["system"]);
  const saved = activeCheckpoint(manager.getBranch());
  assert.ok(saved?.retained);
  const afterCompaction = requests.length;
  await session.prompt("Continue after compaction.");
  await session.prompt("Continue again.");
  // Anthropic rejects a thread over the signed block, so these turns are sent complete.
  const continued = requests.slice(afterCompaction);
  assert.equal(continued.length, 2);
  for (const request of continued) {
    assert.ok(!request["compaction"]);
    assert.equal(request["thread"], undefined);
    assert.ok(request["system"]);
    assert.deepEqual(objects(request["messages"])[0], { role: "assistant", content: [block] });
    assert.deepEqual(
      objects(request["messages"]).slice(1, 1 + saved.retained.messages.length),
      saved.retained.messages,
    );
  }
});

test("Pi automatic threshold invokes native compaction", async (t) => {
  const { session, manager, requests } = await setup(t, { automatic: true });
  const reasons: string[] = [];
  session.subscribe((event) => {
    if (event.type === "compaction_start") reasons.push(event.reason);
  });
  await session.prompt("Automatic compaction fixture.");
  assert.ok(activeCheckpoint(manager.getBranch()));
  assert.equal(requests.filter((request) => request["compaction"]).length, 1);
  assert.deepEqual(reasons, ["threshold"]);
});

test("disabled feature leaves ordinary requests unchanged", async (t) => {
  const { session, requests } = await setup(t, { enabled: false });
  await session.prompt("No compaction.");
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.["compaction"], undefined);
});

test("keep-tail compaction preserves thinking, survives cold resume, and compacts repeatedly", async (t) => {
  const { session, manager, requests, create } = await setup(t, {
    keepRecentTokens: 1,
    managed: true,
    persistent: true,
  });
  await session.prompt("Older facts.");
  await session.prompt("Recent facts.");
  const before = manager.getLeafId();
  const original = [...session.messages];
  await session.compact();
  const saved = activeCheckpoint(manager.getBranch());
  assert.ok(saved?.retained);
  assert.equal(saved.retained.messages[0]?.["role"], "assistant");
  assert.ok(saved.retained.leading);
  assert.deepEqual(
    session.messages.map((message) => message.role),
    ["system", "compactionSummary", "assistant"],
  );
  assert.deepEqual(session.messages[2], original.at(-1));
  const summary = requests.at(-1);
  assert.ok(summary);
  // The last response is kept, not summarized.
  assert.equal(objects(summary["messages"]).at(-1)?.["role"], "system");
  assert.equal(
    object(object(summary["thinking"])["block_binding"])["prefix_mismatch_behavior"],
    "error",
  );
  const file = manager.getSessionFile();
  assert.ok(file);
  session.dispose();
  const restored = SessionManager.open(file);
  const resumed = await create(restored);
  await resumed.prompt("Continue after restart.");
  const request = requests.at(-1);
  assert.ok(request);
  const replayed = objects(request["messages"]);
  assert.deepEqual(replayed[0], { role: "assistant", content: [block] });
  assert.deepEqual(replayed.slice(1, 1 + saved.retained.messages.length), saved.retained.messages);
  assert.equal(
    object(object(request["thinking"])["block_binding"])["prefix_mismatch_behavior"],
    "error",
  );
  await resumed.compact();
  assert.ok(activeCheckpoint(restored.getBranch())?.retained);
  assert.ok(before);
  await resumed.navigateTree(before, { summarize: false });
  assert.equal(activeCheckpoint(restored.getBranch()), undefined);
  await resumed.prompt("Original history branch.");
  assert.equal(JSON.stringify(requests.at(-1)).includes("test-signature"), false);
});

const noteTool = defineTool({
  name: "note",
  label: "Note",
  description: "Record a note.",
  parameters: Type.Object({ text: Type.String() }),
  execute,
});
const shellResult = {
  output: "Synthetic shell output: project Lantern.\n",
  exitCode: 0,
  cancelled: false,
  truncated: false,
};
const names = (request: JsonObject | undefined) =>
  objects(request?.["tools"]).map((tool) => tool["name"]);
const inlineTools = (request: JsonObject | undefined) =>
  objects(request?.["messages"]).flatMap((message) =>
    objects(message["content"]).flatMap((item) => {
      if (item["type"] !== "tool_addition") return [];
      const tool = object(item["tool"]);
      return tool["type"] === "tool_definition" ? [object(tool["definition"])["name"]] : [];
    }),
  );
const promptFirstEntries = (manager: SessionManager) =>
  manager
    .getBranch()
    .filter((entry) => entry.type === "custom" && entry.customType === PROMPT_FIRST_TYPE);

test("a shell command before the first prompt keeps the prompt and initial tools leading every request", async (t) => {
  const { session, manager, requests } = await setup(t, {
    modelId: "claude-opus-5-5",
    managed: true,
    patchSystem: false,
    customTools: [reportTool, noteTool],
  });
  session.setActiveToolsByName(["report"]);
  session.recordBashResult("printf Lantern", shellResult);
  await session.prompt("Remember the synthetic project Lantern.");
  const first = requests.at(-1);
  assert.ok(first);
  assert.match(JSON.stringify(first["system"]), /Synthetic system before patch/);
  assert.match(JSON.stringify(objects(first["messages"])[0]), /Synthetic shell output/);
  // Pi's placeholder shows it keeps `tools` fixed and defines later tools inline.
  assert.deepEqual(names(first), ["report", "__pi_deferred_placeholder__"]);

  session.setActiveToolsByName(["report", "note"]);
  await session.prompt("Continue.");
  const second = requests.at(-1);
  assert.ok(second);
  assert.deepEqual(second["system"], first["system"]);
  assert.deepEqual(second["tools"], first["tools"]);
  assert.deepEqual(inlineTools(second), ["note"]);
  const sent = objects(first["messages"]);
  assert.equal(
    messageHash(objects(second["messages"]).slice(0, sent.length)),
    messageHash(sent),
    "The earlier request must stay an unchanged prefix.",
  );
  assert.equal(promptFirstEntries(manager).length, 1);

  await session.compact();
  const summary = requests.at(-1);
  assert.ok(summary?.["compaction"]);
  assert.deepEqual(summary["system"], first["system"]);
  assert.deepEqual(summary["tools"], first["tools"]);
  const turns = objects(second["messages"]);
  assert.equal(
    messageHash(objects(summary["messages"]).slice(0, turns.length)),
    messageHash(turns),
    "The summary request must share the turns' prefix, including the inline tool.",
  );
});

test("keep-tail compaction retains recent messages after a shell command before the first prompt", async (t) => {
  const { session, manager } = await setup(t, {
    modelId: "claude-opus-5-5",
    managed: true,
    patchSystem: false,
    keepRecentTokens: 1,
    customTools: [reportTool],
  });
  session.recordBashResult("printf Lantern", shellResult);
  await session.prompt("Older facts.");
  await session.prompt("Recent facts.");
  await session.compact();
  assert.ok(activeCheckpoint(manager.getBranch())?.retained);
});

test("a summary request after a finished response marks that response as a cache breakpoint", async (t) => {
  const { session, requests } = await setup(t, {
    modelId: "claude-opus-5-5",
    managed: true,
    patchSystem: false,
  });
  await session.prompt("Remember the synthetic project Lantern.");
  await session.compact();
  const summary = requests.at(-1);
  assert.ok(summary?.["compaction"]);
  const marked = objects(summary["messages"]).flatMap((message, index) =>
    objects(message["content"]).some((block) => block["cache_control"] !== undefined)
      ? [[index, message["role"]]]
      : [],
  );
  const reply = objects(summary["messages"]).findLastIndex(
    (message) => message["role"] === "assistant",
  );
  assert.deepEqual(marked, [[reply, "assistant"]]);
});

test("a session answered before the prompt moved keeps its original order", async (t) => {
  const { session, requests, create } = await setup(t, {
    modelId: "claude-opus-5-5",
    managed: true,
    patchSystem: false,
    customTools: [reportTool],
  });
  await session.prompt("Remember the synthetic project Lantern.");
  // Rebuild the session as an earlier version left it: the shell output first, then a response
  // bound to that order, and no record of a move.
  const earlier = SessionManager.inMemory(session.sessionManager.getCwd());
  earlier.appendMessage({
    role: "bashExecution",
    command: "printf Lantern",
    ...shellResult,
    timestamp: 1,
  });
  for (const message of session.messages) {
    if (message.role === "branchSummary" || message.role === "compactionSummary") continue;
    earlier.appendMessage(message);
  }
  const resumed = await create(earlier);
  await resumed.prompt("Continue.");
  const request = requests.at(-1);
  assert.ok(request);
  assert.match(JSON.stringify(objects(request["messages"])[0]), /Synthetic shell output/);
  // The prompt stays a mid-conversation system message.
  assert.equal(request["system"], undefined);
  assert.match(JSON.stringify(request["messages"]), /Synthetic system before patch/);
  assert.equal(promptFirstEntries(earlier).length, 0);
});

test("tail retention cancels without a qualifying recorded boundary and never falls back to full history", async (t) => {
  const { session, manager, requests } = await setup(t, { keepRecentTokens: 200000 });
  await session.prompt("A short conversation.");
  const leaf = manager.getLeafId();
  await assert.rejects(session.compact(), /cancelled/i);
  assert.equal(manager.getLeafId(), leaf);
  assert.equal(requests.length, 1);
});

test("changed system instructions reject native tail selection and replay before transmission", async (t) => {
  const { session, manager, requests, setSystem } = await setup(t, { keepRecentTokens: 1 });
  await session.prompt("Original system.");
  const leaf = manager.getLeafId();
  setSystem("Changed system.");
  await assert.rejects(session.compact(), /cancelled/i);
  assert.equal(manager.getLeafId(), leaf);
  assert.equal(requests.length, 1);
  setSystem("Patched synthetic system.");
  await session.compact();
  setSystem("Changed again.");
  await session.prompt("Must not transmit.");
  assert.equal(requests.length, 2);
  const last = session.messages.at(-1);
  assert.ok(last?.role === "assistant" && last.stopReason === "error");
});

test("automatic compaction can retain the last native response", async (t) => {
  const { session, manager } = await setup(t, {
    keepRecentTokens: 1,
    automatic: true,
    managed: true,
  });
  await session.prompt("Automatic retained thinking.");
  assert.ok(activeCheckpoint(manager.getBranch())?.retained);
  assert.deepEqual(
    session.messages.map((message) => message.role),
    ["system", "compactionSummary", "assistant"],
  );
});

test("retention rounds up to an earlier safe request when the latest response is too small", async (t) => {
  const { session, manager, requests } = await setup(t, { keepRecentTokens: 16 });
  await session.prompt("Old facts.");
  await session.prompt("Recent exact instruction with enough text to retain across compaction.");
  const original = [...session.messages];
  await session.compact();
  assert.equal(session.messages[0]?.role, "system");
  assert.equal(session.messages[1]?.role, "compactionSummary");
  assert.deepEqual(session.messages.slice(2), original.slice(2));
  assert.equal(activeCheckpoint(manager.getBranch())?.retained?.messages.length, 3);
  const request = requests.at(-1);
  assert.ok(request);
  assert.equal(objects(request["messages"]).length, 1);
  assert.equal(JSON.stringify(request["messages"]).includes("Recent exact instruction"), false);
});

test("retained replay survives a prompt update after the checkpoint", async (t) => {
  // Fable-class models receive later sections in place. Pi 0.87 folds them into the
  // leading prompt when a `context` handler changes the message list, which would
  // change the bound `system` template and reject the retained history.
  const { session, requests, setSection } = await setup(t, {
    keepRecentTokens: 1,
    managed: true,
    patchSystem: false,
  });
  await session.prompt("Older facts.");
  await session.prompt("Recent facts.");
  await session.compact();
  const saved = activeCheckpoint(session.sessionManager.getBranch());
  assert.ok(saved?.retained);
  setSection("Updated after the checkpoint.");
  await session.prompt("Continue with the update.");
  const last = session.messages.at(-1);
  assert.ok(last?.role === "assistant");
  assert.equal(last.stopReason, "stop", last.errorMessage);
  const request = requests.at(-1);
  assert.ok(request);
  assert.equal(JSON.stringify(request["system"]).includes("Updated after the checkpoint"), false);
  const replayed = objects(request["messages"]);
  assert.deepEqual(replayed[0], { role: "assistant", content: [block] });
  assert.ok(replayed.some((message) => message["role"] === "system"));
  assert.match(JSON.stringify(replayed), /Updated after the checkpoint/);
});

test("context edits on retained entries are honoured", async (t) => {
  const { session, manager, requests } = await setup(t, { keepRecentTokens: 1 });
  await session.prompt("Older facts.");
  await session.prompt("Recent facts.");
  const answer = manager
    .getBranch()
    .findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
  assert.ok(answer);
  manager.appendContextEdit(answer.id, { content: "Edited recent answer." });
  session.refreshContext();
  await session.compact();
  const saved = activeCheckpoint(manager.getBranch());
  assert.ok(saved?.retained);
  assert.match(JSON.stringify(saved.retained.messages), /Edited recent answer/);
  await session.prompt("Continue.");
  const replayed = objects(object(requests.at(-1))["messages"]);
  assert.deepEqual(replayed[0], { role: "assistant", content: [block] });
  assert.match(JSON.stringify(replayed[1]), /Edited recent answer/);
});

test("prompt updates folded into the compaction snapshot cancel keep-tail before billing", async (t) => {
  // Fable-class models receive later prompt sections in place, so the request prompt stays
  // the initial one. Pi's compaction snapshot replays the section into the leading prompt,
  // which the retained thinking was never bound to.
  const { session, manager, requests, setSection } = await setup(t, {
    keepRecentTokens: 1,
    managed: true,
    patchSystem: false,
  });
  await session.prompt("Before the prompt update.");
  setSection("Added mid-conversation.");
  await session.prompt("After the prompt update.");
  const request = requests.at(-1);
  assert.ok(request);
  assert.equal(JSON.stringify(request["system"]).includes("Added mid-conversation"), false);
  assert.match(JSON.stringify(request["messages"]), /Added mid-conversation/);
  const leaf = manager.getLeafId();
  await assert.rejects(session.compact(), /cancelled/i);
  assert.equal(manager.getLeafId(), leaf);
  assert.equal(activeCheckpoint(manager.getBranch()), undefined);
  assert.equal(
    requests.some((entry) => entry["compaction"] !== undefined),
    false,
  );
});

test("prompt updates collapsed into the leading prompt keep later turns retainable", async (t) => {
  const { session, manager, requests, setSection } = await setup(t, {
    keepRecentTokens: 1,
    patchSystem: false,
  });
  await session.prompt("Before the prompt update.");
  setSection("Collapsed mid-conversation.");
  await session.prompt("Bound to the updated prompt.");
  await session.prompt("Retained after the update.");
  await session.compact();
  const saved = activeCheckpoint(manager.getBranch());
  assert.equal(saved?.retained?.messages.length, 1);
  const summary = requests.findLast((entry) => entry["compaction"] !== undefined);
  assert.ok(summary);
  assert.match(JSON.stringify(summary["system"]), /Collapsed mid-conversation/);
  // The summarized prefix ends with the last user turn; only its response is retained.
  assert.equal(objects(summary["messages"]).at(-1)?.["role"], "user");
  assert.equal(saved?.retained?.messages[0]?.["role"], "assistant");
  await session.prompt("Continue.");
  const replayed = objects(object(requests.at(-1))["messages"]);
  assert.deepEqual(replayed[0], { role: "assistant", content: [block] });
  assert.deepEqual(replayed.slice(1, 2), saved?.retained?.messages);
});

test("system changes while summarization runs invalidate the result before it is applied", async (t) => {
  const { session, manager, requests, setSystem, interrupt } = await setup(t, {
    keepRecentTokens: 1,
  });
  await session.prompt("Original instructions.");
  const leaf = manager.getLeafId();
  interrupt(() => setSystem("Changed during the summary."));
  await assert.rejects(session.compact(), /cancelled/i);
  assert.equal(manager.getLeafId(), leaf);
  assert.equal(activeCheckpoint(manager.getBranch()), undefined);
  assert.equal(requests.length, 2);
});

test("forked sessions replay the exact retained thinking without modifying the original file", async (t) => {
  const { session, manager, requests, create } = await setup(t, {
    keepRecentTokens: 1,
    managed: true,
    persistent: true,
  });
  await session.prompt("Forkable native history.");
  await session.compact();
  const saved = activeCheckpoint(manager.getBranch());
  assert.ok(saved?.retained);
  const file = manager.getSessionFile();
  const leaf = manager.getLeafId();
  assert.ok(file && leaf);
  session.dispose();
  const original = await readFile(file, "utf8");
  const forkManager = SessionManager.open(file);
  const forkFile = forkManager.createBranchedSession(leaf);
  assert.ok(forkFile && forkFile !== file);
  const fork = await create(forkManager);
  await fork.prompt("Continue on the fork.");
  const payload = requests.at(-1);
  assert.ok(payload);
  assert.deepEqual(
    objects(payload["messages"]).slice(1, 1 + saved.retained.messages.length),
    saved.retained.messages,
  );
  assert.equal(await readFile(file, "utf8"), original);
});

for (const codemode of ["on", "only"] as const) {
  for (const keepRecentTokens of [0, 1]) {
    test(`native compaction declares the turn tools under codemode ${codemode} mode with keepRecentTokens=${keepRecentTokens}`, async (t) => {
      const { session, requests } = await setup(t, { codemode, keepRecentTokens });
      await session.prompt("Remember the synthetic project Lantern.");
      await session.prompt("Remember the synthetic city Harbor.");
      const turn = requests.at(-1);
      assert.ok(turn);
      const names = objects(turn["tools"]).map((tool) => tool["name"]);
      assert.deepEqual(names.includes("report"), codemode === "on");
      assert.ok(names.includes("codemode") && names.includes("handoff"));
      await session.compact();
      const summary = requests.at(-1);
      assert.ok(summary?.["compaction"]);
      assert.deepEqual(summary["tools"], turn["tools"]);
      await session.prompt("Continue.");
      const continued = requests.at(-1);
      assert.ok(continued && !continued["compaction"]);
      assert.deepEqual(continued["tools"], turn["tools"]);
      assert.match(JSON.stringify(continued["messages"]), /test-opaque-content/);
    });
  }
}

for (const keepRecentTokens of [0, 1]) {
  test(`codemode only mode keeps a direct tool added mid-session out of summaries with keepRecentTokens=${keepRecentTokens}`, async (t) => {
    const { session, requests } = await setup(t, {
      codemode: "only",
      keepRecentTokens,
      modelId: "claude-opus-5-5",
      managed: true,
    });
    session.setActiveToolsByName(["handoff", "codemode"]);
    await session.prompt("Remember the synthetic project Lantern.");
    // A later system message declares `report`; Pi hides it from requests.
    session.setActiveToolsByName(["report", "handoff", "codemode"]);
    await session.prompt("Remember the synthetic city Harbor.");
    const turn = requests.at(-1);
    assert.ok(turn && !turn["compaction"]);
    assert.doesNotMatch(JSON.stringify(turn), /"report"/);
    // Pi 1.9.0 lists the callable tools in the system prompt, not in the `codemode`
    // description, so adding `report` leaves the declared tools unchanged and
    // keep-tail compaction proceeds.
    await session.compact();
    const summary = requests.filter((request) => request["compaction"]).at(-1);
    assert.ok(summary);
    assert.deepEqual(summary["tools"], turn["tools"]);
    assert.doesNotMatch(JSON.stringify(summary), /"report"/);
    await session.prompt("Continue.");
    const last = session.messages.at(-1);
    assert.ok(last?.role === "assistant" && last.stopReason === "stop", JSON.stringify(last));
  });
}

test("a tool removed before keep-tail compaction cancels before billing", async (t) => {
  const { session, requests } = await setup(t, {
    codemode: "on",
    keepRecentTokens: 1,
    modelId: "claude-opus-5-5",
    managed: true,
  });
  await session.prompt("Remember the synthetic project Lantern.");
  session.setActiveToolsByName(["handoff", "codemode"]);
  await session.prompt("Remember the synthetic city Harbor.");
  const summaries = () => requests.filter((request) => request["compaction"]).length;
  // Pi's compacted snapshot declares only current tools, so the retained tail
  // cannot replay; keep-tail cancels before any summary request.
  await assert.rejects(session.compact(), /cancelled/);
  assert.equal(summaries(), 0);
  await session.prompt("Continue.");
  const last = session.messages.at(-1);
  assert.ok(last?.role === "assistant" && last.stopReason === "stop", JSON.stringify(last));
});

test("hidden tools are the current transcript tools the last turn did not send", () => {
  const declare = (name: string) => ({
    name,
    description: name,
    parameters: Type.Object({}),
  });
  const messages: Message[] = [
    {
      role: "system",
      content: "prompt",
      toolsAdded: [declare("read"), declare("report"), declare("codemode")],
      timestamp: 0,
    },
    { role: "system", content: "", toolsRemoved: [declare("codemode")], timestamp: 1 },
    { role: "system", content: "", toolsAdded: [declare("codemode")], timestamp: 2 },
  ];
  // OAuth requests send Claude Code's capitalized name for `read`.
  const sent = { tools: [{ name: "Read" }, { name: "codemode" }] };
  const hidden = hiddenTools(messages, sent);
  assert.deepEqual([...hidden], ["report"]);
  const projected = withoutHiddenTools(messages, hidden);
  assert.deepEqual(
    projected.flatMap((message) =>
      message.role === "system" ? (message.toolsAdded ?? []).map((tool) => tool.name) : [],
    ),
    ["read", "codemode", "codemode"],
  );
  assert.equal(withoutHiddenTools(messages, new Set()).length, messages.length);
  // A tool the request defined inline was sent.
  assert.deepEqual([...hiddenTools(messages, { ...sent, inlineTools: ["report"] })], []);
});

test("the summary request keeps a tool added inline, so it shares the turns' prefix", async (t) => {
  const { session, manager, requests } = await setup(t, {
    modelId: "claude-opus-5-5",
    managed: true,
    customTools: [reportTool, noteTool],
  });
  session.setActiveToolsByName(["report"]);
  await session.prompt("Remember the synthetic project Lantern.");
  session.setActiveToolsByName(["report", "note"]);
  await session.prompt("Continue.");
  const turn = requests.at(-1);
  assert.ok(turn);
  assert.deepEqual(inlineTools(turn), ["note"]);
  assert.deepEqual(activeTemplate(manager.getBranch(), "claude-opus-5-5")?.["inlineTools"], [
    "note",
  ]);
  await session.compact();
  const summary = requests.at(-1);
  assert.ok(summary?.["compaction"]);
  assert.deepEqual(inlineTools(summary), ["note"]);
  const turns = objects(turn["messages"]);
  assert.equal(
    messageHash(objects(summary["messages"]).slice(0, turns.length)),
    messageHash(turns),
  );
  assert.equal(promptFirstEntries(manager).length, 0);
});
