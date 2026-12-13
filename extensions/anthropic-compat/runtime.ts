// Pi resolves only the pi-ai root, `/compat`, `/oauth`, and `/providers/all` for installed
// extensions. The `/api/*` subpaths are unavailable outside a development checkout.
import { anthropicMessagesApi } from "@earendil-works/pi-ai/compat";
import {
  getCurrentSystemMessage,
  getCurrentTools,
  normalizeContext,
  type Api,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  convertToLlm,
  buildSessionContext,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  STRICT_TOOL_LIMIT_MESSAGES,
  StrictToolLimitError,
  compactRequest,
  supportsCompaction,
} from "./client.ts";
import type { Config } from "./config.ts";
import { object, objects, type JsonObject } from "./json.ts";
import {
  BOUNDARY_TYPE,
  CHECKPOINT_TYPE,
  COMPACTION_CANCELLED_CHANNEL,
  TEMPLATE_TYPE,
  checkpoint,
  endpointFor,
  enforceThinking,
  nativeModel,
  nativeSupport,
  parseSummary,
  referencedTools,
  replay,
  summaryInstructions,
  template,
  toolDefinitions,
} from "./protocol.ts";
import { PROMPT_FIRST_TYPE, promptFirst, promptFirstRecorded } from "./prompt-order.ts";
import { loadSessionConfig, registerSettings } from "./settings.ts";
import {
  REQUEST_TYPE,
  bindingTemplate,
  fingerprint,
  messageHash,
  prepareRetained,
  requestBoundary,
  selectTail,
  type RetainedHistory,
} from "./tail.ts";

const anthropic = anthropicMessagesApi();

/**
 * Serialize a request through Pi's Anthropic adapter without sending it. With `nonStrict`, the
 * first attempt is answered with a strict-tool-limit rejection, so Pi serializes its own retry
 * with `strict: "prefer"` tools non-strict, exactly as it does for a rejected turn. Without such
 * tools, Pi does not retry and the first serialization is already non-strict.
 */
async function prepareRequest(
  model: Model<"anthropic-messages">,
  context: TranscriptContext,
  options: SimpleStreamOptions,
  nonStrict = false,
): Promise<Request> {
  let prepared: Request | undefined;
  let rejected = false;
  await anthropic
    .streamSimple(model, context, {
      ...options,
      maxRetries: 0,
      fetch: (input, init) => {
        prepared = new Request(input, init);
        if (nonStrict && !rejected) {
          rejected = true;
          return Promise.resolve(
            Response.json(
              {
                type: "error",
                error: { type: "invalid_request_error", message: STRICT_TOOL_LIMIT_MESSAGES[1] },
              },
              { status: 400 },
            ),
          );
        }
        return Promise.reject(new Error("Native request prepared without transmission."));
      },
    })
    .result();
  options.signal?.throwIfAborted();
  if (!prepared) throw new Error("Could not serialize the Anthropic compaction request.");
  return prepared;
}

function anthropicModel(model: Model<Api>): model is Model<"anthropic-messages"> {
  return model.api === "anthropic-messages";
}

/**
 * Reject tool calls that still await a result. Pi never sends an errored or aborted response,
 * such as one the user interrupted while it streamed a tool call, so its tool calls never get a
 * result and are skipped here as well.
 */
export function requireCompletedTools(messages: readonly Message[]): void {
  const pending = new Set<string>();
  for (const message of messages) {
    if (message.role === "assistant") {
      if (message.stopReason === "error" || message.stopReason === "aborted") continue;
      for (const item of message.content) {
        if (item.type === "toolCall") pending.add(item.id);
      }
    } else if (message.role === "toolResult") {
      pending.delete(message.toolCallId);
    }
  }
  if (pending.size > 0) throw new Error("Resolve pending tool calls before native compaction.");
}

/**
 * The transcript Pi rebuilds after compaction: its snapshot of the current prompt and
 * tools leads, followed by the retained messages. Serializing this shape, rather than
 * the retained messages alone, proves the tail survives the compaction entry unchanged.
 */
/**
 * Current transcript tools the last turn request did not send. Pi hides them
 * from requests in codemode `only` mode. Pi hides only current tools, and a
 * tool a turn removed is no longer current. A request sends the tools in its
 * `tools` and the ones its messages define inline. Names compare
 * case-insensitively, because OAuth requests send Claude Code's capitalized
 * names for Pi's tools.
 */
export function hiddenTools(
  messages: readonly Message[],
  savedTemplate: JsonObject,
): ReadonlySet<string> {
  const tools = savedTemplate["tools"];
  const inline = savedTemplate["inlineTools"];
  const sent = new Set([
    ...(Array.isArray(tools) ? objects(tools) : []).flatMap((tool) =>
      typeof tool["name"] === "string" ? [tool["name"].toLowerCase()] : [],
    ),
    ...(Array.isArray(inline) ? inline : []).flatMap((name) =>
      typeof name === "string" ? [name.toLowerCase()] : [],
    ),
  ]);
  return new Set(
    getCurrentTools([...messages])
      .map((tool) => tool.name)
      .filter((name) => !sent.has(name.toLowerCase())),
  );
}

/** Remove hidden tools from every tool declaration change, as Pi projects requests. */
export function withoutHiddenTools(
  messages: readonly Message[],
  hidden: ReadonlySet<string>,
): Message[] {
  if (hidden.size === 0) return [...messages];
  return messages.map((message) => {
    if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) {
      return message;
    }
    const { toolsAdded, toolsRemoved, ...rest } = message;
    const added = toolsAdded?.filter((tool) => !hidden.has(tool.name)) ?? [];
    const removed = toolsRemoved?.filter((tool) => !hidden.has(tool.name)) ?? [];
    return {
      ...rest,
      ...(added.length > 0 ? { toolsAdded: added } : {}),
      ...(removed.length > 0 ? { toolsRemoved: removed } : {}),
    };
  });
}

export function compactedTranscript(
  whole: readonly Message[],
  kept: readonly Message[],
): TranscriptContext {
  const snapshot = getCurrentSystemMessage(whole);
  return normalizeContext({ messages: snapshot ? [snapshot, ...kept] : [...kept] });
}

export function activeCheckpoint(entries: readonly SessionEntry[]) {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry?.type !== "compaction") continue;
    const saved = checkpoint(entry.details);
    if (!saved || saved.tools) return saved;
    const names = referencedTools(saved.block);
    if (names.length === 0) return saved;
    // Checkpoints written before 0.0.15 do not record the definitions of the tools their block
    // names. The summary request declared the tools of the last turn before compaction.
    const summarized = activeTemplate(entries.slice(0, index), saved.model);
    return summarized ? { ...saved, tools: toolDefinitions(summarized, names) } : saved;
  }
  return undefined;
}

export function activeTemplate(
  entries: readonly SessionEntry[],
  model: string,
): JsonObject | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry?.type !== "custom" || entry.customType !== TEMPLATE_TYPE) continue;
    const data = object(entry.data);
    if (data["model"] === model) return data;
  }
  return undefined;
}

/**
 * Whether the last turn sent `strict: "prefer"` tools non-strict because Anthropic rejected the
 * strict tool set. `serialized` holds the tools Pi declares strict when no rejection is known;
 * the saved template holds the tools of the last request Anthropic accepted. Pi rejects once
 * and then remembers the rejection for the session, so later turns carry no fallback diagnostic
 * and only the recorded request shows the downgrade.
 */
export function strictToolsDowngraded(serialized: unknown, savedTemplate: JsonObject): boolean {
  const name = (tool: JsonObject) => (typeof tool["name"] === "string" ? tool["name"] : undefined);
  const sent = new Map(
    (Array.isArray(savedTemplate["tools"]) ? objects(savedTemplate["tools"]) : []).map((tool) => [
      name(tool),
      tool,
    ]),
  );
  return (Array.isArray(serialized) ? objects(serialized) : []).some((tool) => {
    if (tool["strict"] !== true) return false;
    const accepted = sent.get(name(tool));
    return accepted !== undefined && accepted["strict"] !== true;
  });
}

export function registerCompatibility(pi: ExtensionAPI, fetcher = fetch): void {
  let context: ExtensionContext | undefined;
  let config: Config | undefined;
  let transform: SimpleStreamOptions["onPayload"];
  let transformModel: string | undefined;

  const configuration = (ctx: Parameters<typeof loadSessionConfig>[0]): Config => {
    config ??= loadSessionConfig(ctx);
    return config;
  };
  const reset = () => {
    context = undefined;
    config = undefined;
    transform = undefined;
    transformModel = undefined;
  };
  // The endpoints of the session's configuration. An invalid configuration serves no model.
  const endpointsOf = (ctx: ExtensionContext | undefined) => {
    if (!ctx) return {};
    try {
      return configuration(ctx).endpoints;
    } catch (_error) {
      // Native compaction reports the invalid configuration when it starts.
      return {};
    }
  };
  // Providers whose Anthropic Messages requests pass through `streamSimple` below. The built-in
  // `anthropic` provider is registered while the extension loads, so Pi uses it from the first
  // request. Another provider is registered once its selected model's base URL matches a
  // configured endpoint. Pi applies a registration made after loading immediately, so the
  // `context_with_system` handler registers it before the request that needs it.
  const hooked = new Set<string>();
  const hook = (ctx: ExtensionContext) => {
    const model = ctx.model;
    if (!model || model.api !== "anthropic-messages" || hooked.has(model.provider)) return;
    if (!endpointFor(model.baseUrl, endpointsOf(ctx))) return;
    hooked.add(model.provider);
    pi.registerProvider(model.provider, { api: "anthropic-messages", streamSimple });
  };
  pi.on("session_start", (_event, ctx) => {
    reset();
    context = ctx;
    hook(ctx);
  });
  pi.on("session_shutdown", reset);
  pi.on("session_tree", (_event, ctx) => {
    context = ctx;
    transform = undefined;
    transformModel = undefined;
  });
  pi.on("model_select", (_event, ctx) => {
    context = ctx;
    transform = undefined;
    transformModel = undefined;
    hook(ctx);
  });
  // The full-transcript event returns messages verbatim. A changed `context`
  // result folds every later system message into the leading one,
  // which changes the serialized `system` template after a checkpoint and
  // breaks retained-history replay.
  pi.on("context_with_system", (event, ctx) => {
    context = ctx;
    hook(ctx);
    // The signed block replaces Pi's summary only in requests that pass through `streamSimple`.
    if (
      !ctx.model ||
      !hooked.has(ctx.model.provider) ||
      !nativeModel(ctx.model, endpointsOf(ctx)) ||
      !activeCheckpoint(ctx.sessionManager.getBranch())
    ) {
      return;
    }
    return { messages: event.messages.filter((message) => message.role !== "compactionSummary") };
  });

  function streamSimple(
    model: Model<Api>,
    messages: TranscriptContext,
    options?: SimpleStreamOptions,
  ): ReturnType<typeof anthropic.streamSimple> {
    if (!anthropicModel(model)) throw new Error("Expected Anthropic Messages API.");
    const turn = context;
    let request = messages;
    // Agent turns of this session lead with the prompt. Other extensions' nested calls keep
    // their own order.
    if (turn && options?.sessionId === turn.sessionManager.getSessionId()) {
      const recorded = promptFirstRecorded(turn.sessionManager.getBranch());
      const ordered = promptFirst(messages.messages, recorded);
      if (ordered) {
        if (!recorded) pi.appendEntry(PROMPT_FIRST_TYPE, { version: 1 });
        request = normalizeContext({ messages: ordered });
      }
    }
    // Pi can serialize a turn twice: after a strict-tool-limit rejection it retries once with
    // preferred strict tools non-strict. Only the request Anthropic accepts is recorded.
    let record: (() => void) | undefined;
    // Anthropic rejects a message thread over a signed compaction block, and Pi then turns
    // threads off for the session after one rejected request. Turns that replay a checkpoint
    // are sent complete instead.
    const replaysCheckpoint =
      turn !== undefined &&
      nativeModel(model, endpointsOf(turn)) &&
      options?.sessionId === turn.sessionManager.getSessionId() &&
      activeCheckpoint(turn.sessionManager.getBranch()) !== undefined;
    return anthropic.streamSimple(model, request, {
      ...options,
      ...(replaysCheckpoint ? { disableContinuation: true } : {}),
      onPayload: async (payload, selected) => {
        record = undefined;
        const updated = await options?.onPayload?.(payload, selected);
        const transformed = object(updated === undefined ? payload : updated);
        const ctx = context;
        if (!ctx || !nativeModel(model, endpointsOf(ctx))) return transformed;
        // One-off summaries and other extensions' nested calls are not agent turns.
        if (options?.sessionId !== ctx.sessionManager.getSessionId()) return transformed;
        transform = options?.onPayload;
        transformModel = model.id;
        const branch = ctx.sessionManager.getBranch();
        const nextTemplate = template(transformed);
        const current = configuration(ctx);
        const final = replay(
          current.enabled && current.keepRecentTokens > 0
            ? enforceThinking(transformed)
            : transformed,
          activeCheckpoint(branch),
        );
        const anchor = ctx.sessionManager.getLeafId();
        record = () => {
          const saved = activeTemplate(ctx.sessionManager.getBranch(), model.id);
          if (JSON.stringify(saved) !== JSON.stringify(nextTemplate)) {
            pi.appendEntry(TEMPLATE_TYPE, nextTemplate);
          }
          if (anchor) pi.appendEntry(REQUEST_TYPE, requestBoundary(final, anchor));
        };
        return final;
      },
      onResponse: async (response, selected) => {
        // Pi also reports failed attempts here, before it retries or resends the request
        // non-strict. Only a successful response means Anthropic accepted this request.
        if (response.status >= 200 && response.status < 300) {
          const accepted = record;
          record = undefined;
          accepted?.();
        }
        await options?.onResponse?.(response, selected);
      },
    });
  }
  hooked.add("anthropic");
  pi.registerProvider("anthropic", { api: "anthropic-messages", streamSimple });

  pi.on("session_before_compact", async (event, ctx) => {
    context = ctx;
    const model = ctx.model;
    if (model?.api !== "anthropic-messages") return;
    try {
      const current = configuration(ctx);
      if (!current.enabled || !nativeModel(model, current.endpoints)) return;
      const leaf = ctx.sessionManager.getLeafId();
      const session = ctx.sessionManager.getSessionId();
      const branch = ctx.sessionManager.getBranch();
      const saved = activeCheckpoint(branch);
      const currentTransform = transformModel === model.id ? transform : undefined;
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (!auth.ok) throw new Error("Anthropic authentication is unavailable.");
      const requestModel = { ...model, baseUrl: auth.baseUrl ?? model.baseUrl };
      const support = nativeSupport(requestModel, configuration(ctx).endpoints);
      if (!support) {
        throw new Error("The request endpoint is not configured for native compaction.");
      }
      const signal = AbortSignal.any([
        event.signal,
        AbortSignal.timeout(configuration(ctx).timeoutSeconds * 1000),
      ]);
      signal.throwIfAborted();
      // An unlisted model is checked first, so a model without native compaction keeps Pi's
      // compaction even in a session without a recorded turn. Listed models skip the request.
      if (support === "live") {
        const probe = await prepareRequest(
          requestModel,
          normalizeContext({
            messages: [{ role: "user", content: "Capability check.", timestamp: 0 }],
          }),
          { ...auth, signal },
        );
        if (!(await supportsCompaction(probe, model.id, signal, fetcher))) {
          ctx.ui.notify(
            "This model does not support native compaction. Pi compaction remains available.",
            "warning",
          );
          return;
        }
      }
      const savedTemplate = activeTemplate(branch, model.id);
      if (!savedTemplate) {
        throw new Error(
          "Run an Anthropic turn before compacting so final system instructions and tools can be captured.",
        );
      }
      // Prompt and tool declarations travel as system messages inside the transcript.
      const active = buildSessionContext(branch, leaf).messages;
      // Pi leaves tools it hides (codemode `only` mode) out of every request
      // after extensions see the transcript. The saved template lists the tools
      // the last turn sent, so the others are removed here as Pi removes them.
      const transcript = convertToLlm(
        saved ? active.filter((message) => message.role !== "compactionSummary") : active,
      );
      const hidden = hiddenTools(transcript, savedTemplate);
      const visible = withoutHiddenTools(transcript, hidden);
      // The summary request follows the turns' prompt order, so it matches their requests.
      const messages = promptFirst(visible, promptFirstRecorded(branch)) ?? visible;
      requireCompletedTools(messages);
      const level = pi.getThinkingLevel();
      const serializationOptions: SimpleStreamOptions = {
        ...auth,
        signal,
        ...(level === "off" ? {} : { reasoning: level }),
        maxTokens: Math.min(configuration(ctx).maxSummaryTokens, model.maxTokens),
        onPayload: async (payload, selected) => {
          const updated = await currentTransform?.(payload, selected);
          const result = object(updated === undefined ? payload : updated);
          if (!currentTransform) {
            for (const key of ["system", "tools", "thinking", "output_config"] as const) {
              if (savedTemplate[key] === undefined) delete result[key];
              else result[key] = savedTemplate[key];
            }
          }
          return configuration(ctx).keepRecentTokens > 0 ? enforceThinking(result) : result;
        },
      };
      // The retained tail must be checked against the tools Pi will send after
      // compaction, which come from the compacted snapshot. Saved tools would
      // hide a tool change and let a billed summary strand the conversation.
      const tailSerializationOptions: SimpleStreamOptions = {
        ...serializationOptions,
        onPayload: async (payload, selected) => {
          const result = object(await serializationOptions.onPayload?.(payload, selected));
          if (!currentTransform) {
            const serialized = object(payload)["tools"];
            if (serialized === undefined) delete result["tools"];
            else result["tools"] = serialized;
          }
          return result;
        },
      };
      // Serialize without transmission, then select only a proven earlier request.
      const serialize = async (nonStrict: boolean) => {
        // The tools Pi declares before any transform, from the first (strict) attempt.
        let piTools: unknown;
        const request = await prepareRequest(
          requestModel,
          normalizeContext({ messages }),
          {
            ...serializationOptions,
            onPayload: async (payload, selected) => {
              if (piTools === undefined) piTools = object(payload)["tools"] ?? null;
              return serializationOptions.onPayload?.(payload, selected);
            },
          },
          nonStrict,
        );
        const payload = replay(object(await request.clone().json()), saved);
        if (payload["model"] !== model.id) {
          throw new Error("A provider transform changed the summary model. History was preserved.");
        }
        return { request, payload, piTools };
      };
      // After Anthropic rejects the strict tool set, Pi sends later turns non-strict until it
      // restarts, and then sends the strict set first again. Retained messages replay only
      // behind the tools they were answered with, so such sessions compact the full history.
      const strict = await serialize(false);
      const rejectedStrict = strictToolsDowngraded(strict.piTools, savedTemplate);
      let { request: whole, payload: wholePayload } = rejectedStrict
        ? await serialize(true)
        : strict;
      const keepRecentTokens = configuration(ctx).keepRecentTokens;
      const managedEffort = model.compat?.supportsMidConvoEffort === true;
      let fullHistoryFallback = keepRecentTokens > 0 && rejectedStrict;
      let selection =
        keepRecentTokens > 0 && !rejectedStrict
          ? selectTail(branch, leaf, wholePayload, keepRecentTokens, managedEffort)
          : undefined;
      let retained: RetainedHistory | undefined;
      if (selection) {
        const keptMessages = withoutHiddenTools(convertToLlm(selection.keptMessages), hidden);
        requireCompletedTools(keptMessages);
        const tailRequest = await prepareRequest(
          requestModel,
          compactedTranscript(messages, keptMessages),
          tailSerializationOptions,
        );
        retained = prepareRetained(
          selection.tail,
          object(await tailRequest.json()),
          selection.template,
          selection.prefix.at(-1),
          managedEffort,
        );
      }
      const summaryRequest = () =>
        new Request(whole.url, {
          method: "POST",
          headers: whole.headers,
          body: JSON.stringify(
            selection ? { ...wholePayload, messages: selection.prefix } : wholePayload,
          ),
        });
      const summarize = () =>
        compactRequest(
          summaryRequest(),
          Math.min(configuration(ctx).maxSummaryTokens, model.maxTokens),
          signal,
          summaryInstructions(configuration(ctx).summaryInstructions, event.customInstructions),
          fetcher,
          {
            onRetry: ({ attempt, maxRetries, delayMs, reason }) => {
              ctx.ui.notify(
                `Native compaction failed (${reason}). Retrying in ${Math.ceil(delayMs / 1000)} s, attempt ${attempt} of ${maxRetries}.`,
                "warning",
              );
            },
          },
        );
      let raw: JsonObject;
      try {
        raw = await summarize();
      } catch (error) {
        if (!(error instanceof StrictToolLimitError)) throw error;
        // Follow Pi: retry once with preferred strict tools non-strict. Retained messages
        // cannot follow the changed tools, so the retry summarizes the full history.
        const downgraded = await serialize(true);
        if (JSON.stringify(downgraded.payload) === JSON.stringify(wholePayload)) throw error;
        whole = downgraded.request;
        wholePayload = downgraded.payload;
        if (selection) {
          selection = undefined;
          retained = undefined;
          fullHistoryFallback = true;
        }
        raw = await summarize();
      }
      const result = parseSummary(raw, model);
      // Replay must declare every tool the block's net tool changes name.
      const referenced = referencedTools(result.block);
      const referencedDefinitions = toolDefinitions(
        selection ? { ...wholePayload, messages: selection.prefix } : wholePayload,
        referenced,
      );
      if (referencedDefinitions.length !== referenced.length) {
        throw new Error(
          "The summary refers to a tool the summary request did not declare. History was preserved.",
        );
      }
      signal.throwIfAborted();
      if (selection) {
        const verification = await prepareRequest(
          requestModel,
          normalizeContext({ messages }),
          serializationOptions,
        );
        const verifiedPayload = replay(object(await verification.json()), saved);
        if (
          fingerprint(bindingTemplate(verifiedPayload)) !==
            fingerprint(bindingTemplate(wholePayload)) ||
          messageHash(objects(verifiedPayload["messages"])) !==
            messageHash(objects(wholePayload["messages"]))
        ) {
          throw new Error(
            "System, tools, or history changed during compaction. The summary was not applied.",
          );
        }
      }
      if (
        ctx.sessionManager.getSessionId() !== session ||
        ctx.sessionManager.getLeafId() !== leaf ||
        ctx.model?.id !== model.id
      ) {
        throw new Error("The session changed during compaction. The summary was not applied.");
      }
      // Full-history mode needs an empty boundary. Keep-tail mode points to the
      // original first retained entry. Neither mode deletes historical entries.
      if (fullHistoryFallback) {
        ctx.ui.notify(
          "Anthropic rejects this session's strict tool set, so native compaction summarized the full history instead of retaining recent messages.",
          "warning",
        );
      }
      if (!selection) pi.appendEntry(BOUNDARY_TYPE, { version: 1 });
      const boundary = selection?.firstKeptEntryId ?? ctx.sessionManager.getLeafId();
      if (!boundary) throw new Error("Could not record the compaction boundary.");
      return {
        compaction: {
          summary: result.summary,
          firstKeptEntryId: boundary,
          tokensBefore: event.preparation.tokensBefore,
          usage: result.usage,
          details: {
            type: CHECKPOINT_TYPE,
            version: 1,
            model: model.id,
            block: result.block,
            ...(retained ? { retained } : {}),
            ...(referencedDefinitions.length > 0 ? { tools: referencedDefinitions } : {}),
          },
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Native compaction failed.";
      // No automatic switch to a text-summary algorithm after a native failure.
      ctx.ui.notify(message, "error");
      pi.events.emit(COMPACTION_CANCELLED_CHANNEL, {
        source: "pi-anthropic-compat",
        reason: message,
      });
      return { cancel: true };
    }
  });

  registerSettings(pi, {
    get: configuration,
    set: (next) => {
      config = next;
    },
  });
}
