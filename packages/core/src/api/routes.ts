import {
  FastifyInstance,
  FastifyRequest,
  FastifyReply,
} from "fastify";
import { CCR_SELF_PROVIDER_NAME } from "@wengine-ai/claude-code-router-shared";
import { builtinWebSearch, RegisterProviderRequest, LLMProvider, type UnifiedTool } from "@/types/llm";
import { sendUnifiedRequest } from "@/utils/request";
import { createApiError } from "./middleware";
import type { ChatCompletionCapture } from "../ccr/chat-completion-capture";
import { probeAnswer, rebuildAnswerStream } from "./empty-answer-guard";
import { type PluginRegistry, isPluginClassifiedError } from "../provider-plugins/registry";
import { ensurePluginRequestState, pluginAttemptBudget, pluginTerminalFailure, rememberPluginFailure } from "./plugin-request-state";
import { pluginResponseError, describeTransportFailure } from "./plugin-response-error";
import {
  isDebugLogEnabled,
  getDebugLogOptions,
  logProviderRequest,
  logProviderResponse,
  readStreamForDebug,
} from "@/utils/debug-log";
import { version } from "../../package.json";
import { ConfigService } from "@/services/config";
import { ProviderService } from "@/services/provider";
import { TransformerService } from "@/services/transformer";
import { Transformer } from "@/types/transformer";
import { getHealthStore } from "@/services/provider-health";
import { captureRateLimitHeaders, isRateLimitMessage } from "@/services/rate-limit";
import { getFallbackPromotionStore } from "@/utils/fallback-promotion";
import { rebindSessionModel } from "@/utils/concurrency-router";
import { OpenAIResponsesTransformer } from "../transformer/openai.responses.transformer";
import {
  isEventStreamResponse,
  looksLikeSSE,
  parseResponseJson,
  peekBodyForSSE,
  readBodyForSSE,
} from "../transformer/response-body";
import { router, findProviderModel, ProjectRoutingError } from "@/utils/router";
import { resolveProviderProxyUrl } from "@/services/proxy";

// Matches the CCR model-family aliases that CCR injects into managed clients
// (e.g. "ccr-opus", "ccr-sonnet[1m]"). Codex sends one of these as a bare model
// name to /v1/responses.
export const CCR_FAMILY_ALIAS = /^ccr-(opus|sonnet|haiku)(\[1m\])?$/i;

/**
 * Normalize a Responses API (Codex) request body into a unified chat request so
 * downstream transformers (and the family router) can process it.
 * Codex sends: { model, input: [...], instructions, tools, stream, ... }
 * We convert to: { model, messages: [...], system, tools, stream, ... }
 */
export function normalizeResponsesBody(body: any): void {
  const messages: any[] = [];
  const input = Array.isArray(body.input) ? body.input : [body.input];
  for (const item of input) {
    if (item.type === "function_call") {
      messages.push({
        role: "assistant",
        tool_calls: [{
          id: item.call_id,
          type: "function",
          function: { name: item.name, arguments: item.arguments || "{}" },
        }],
      });
    } else if (item.type === "function_call_output") {
      messages.push({
        role: "tool",
        tool_call_id: item.call_id,
        content: typeof item.output === "string" ? item.output : JSON.stringify(item.output),
      });
    } else if (item.type === "reasoning") {
      // Preserve reasoning items (thinking summaries from auto-compact) so the
      // downstream model can see compacted context. Convert to an assistant
      // message with thinking content so non-OpenAI providers can process it.
      const summaryText = Array.isArray(item.summary)
        ? item.summary
            .filter((s: any) => s.type === "summary_text" && s.text)
            .map((s: any) => s.text)
            .join("\n")
        : "";
      if (summaryText) {
        messages.push({
          role: "assistant",
          content: [{ type: "text", text: `[reasoning]\n${summaryText}` }],
          _reasoningItem: true,  // marker for transformRequestIn to restore
        });
      }
    } else if (item.role) {
      // user / assistant / system messages
      let content = item.content;
      // Convert Responses API content format to unified format
      if (Array.isArray(content)) {
        content = content.map((c: any) => {
          if (c.type === "input_text") return { type: "text", text: c.text };
          if (c.type === "output_text") return { type: "text", text: c.text };
          if (c.type === "input_image") return { type: "image_url", image_url: { url: c.image_url }, media_type: c.mime_type };
          return c;
        });
      }
      messages.push({ role: item.role, content });
    }
  }
  body.messages = messages;
  delete body.input;
  // Move instructions to system
  if (body.instructions && typeof body.instructions === "string") {
    body.system = body.instructions;
    delete body.instructions;
  }
  // Normalize tools from Responses API format to OpenAI format
  if (Array.isArray(body.tools)) {
    body.tools = body.tools
      .filter((tool: any) => tool && typeof tool === "object")
      .map((tool: any) => {
        // Responses API tools: { type: "function", name: "X", description: "...", parameters: {...} }
        if (tool.type === "function" && tool.name && !tool.function) {
          return {
            type: "function",
            function: {
              name: tool.name,
              description: tool.description || "",
              parameters: tool.parameters || { type: "object", properties: {} },
            },
          };
        }
        // Standard OpenAI format already
        if (tool.function?.name) {
          return tool;
        }
        // Codex web_search tool
        if (tool.type === "web_search") {
          return {
            [builtinWebSearch]: true,
            type: "function",
            function: {
              name: "web_search",
              description: "Search the web",
              parameters: { type: "object", properties: { query: { type: "string" } } },
            },
          };
        }
        // Drop malformed tools rather than crashing downstream
        return null;
      })
      .filter(Boolean);
  }
  // Normalize reasoning
  if (body.reasoning && typeof body.reasoning === "object") {
    body.reasoning = { enabled: true, effort: body.reasoning.effort };
  }
  // Remove Responses API-specific fields that are meaningless for third-party
  // providers. CCR does not implement a conversation store, so:
  //   - store: OpenAI server-side conversation storage (not supported by CCR)
  //   - previous_response_id: references a stored response (CCR cannot resolve it)
  //   - include: requests extra data in response (not supported by third-party APIs)
  // Keeping these fields would either cause errors at third-party providers or
  // silently be ignored, breaking auto-compact context continuity.
  delete body.store;
  delete body.previous_response_id;
  delete body.include;
}

// Extend FastifyInstance to include custom services
declare module "fastify" {
  interface FastifyInstance {
    pluginRegistry: PluginRegistry;
    configService: ConfigService;
    providerService: ProviderService;
    transformerService: TransformerService;
    recordUsage?: (data: any) => void;
  }

  interface FastifyRequest {
    provider?: string;
    chatCompletionCapture?: ChatCompletionCapture;
    sourceInputUsage?: import("../ccr/effective-input-usage").InputUsageCapture;
  }
}

/**
 * Main handler for transformer endpoints
 * Coordinates the entire request processing flow: validate provider, handle request transformers,
 * send request, handle response transformers, format response
 */
async function handleTransformerEndpoint(
  req: FastifyRequest,
  reply: FastifyReply,
  fastify: FastifyInstance,
  transformer: any
) {
  const body = req.body as any;
  if (req.chatCompletionCapture) delete req.chatCompletionCapture.unbookedAttempt;
  ((req as any).ccrHookOrder ||= []).push("handler");
  // Initialize on the original request before any fallback spreads it.
  ensurePluginRequestState(req);

  // Stamp codex detection BEFORE any throwing validation: handleFallback reads
  // the stamp off the spread request, and a request that dies at normalize /
  // family-router / provider lookup must still fall back with the correct
  // client response format.
  const codexDetected = isCodexClient(req);
  (req as any).codexDetected = codexDetected;

  // Normalize Responses API (Codex) format into a unified chat request BEFORE
  // provider resolution. This must happen first so that a CCR family alias can be
  // routed through the shared family router below, which needs messages/system/tools
  // to count tokens.
  if (transformer.endPoint === "/v1/responses" && body?.input && !body?.messages) {
    normalizeResponsesBody(body);
  }

  // OpenAI clients can address a family by alias on either wire protocol.
  // Keep explicit targets and bare catalog names on the direct lookup path.
  const isChat = transformer.endPoint === "/v1/chat/completions";
  if (isChat) (req as any).originalModel ??= body?.model;
  if (
    (isChat || transformer.endPoint === "/v1/responses") &&
    !req.provider &&
    typeof body?.model === "string" &&
    CCR_FAMILY_ALIAS.test(body.model)
  ) {
    await router(req, reply, {
      configService: fastify.configService,
      tokenizerService: (fastify as any).tokenizerService,
    });
  }

  // A still-unresolved Chat alias must not enter catalog lookup: the CLI's
  // preset self provider advertises these names and points back to CCR.
  if (isChat && !req.provider && typeof body?.model === "string" && CCR_FAMILY_ALIAS.test(body.model)) {
    throw createApiError("No upstream route configured for this model family", 404, "provider_not_found");
  }

  // Direct Chat requests skip router(), which normally copies Router.fallback
  // onto the request. Preserve a family's project-specific fallback settings.
  if (isChat && !(req as any).strictProjectRouting) {
    (req as any).fallbackConfig ??= fastify.configService.get("Router")?.fallback;
  }

  // OpenAI endpoints resolve the provider here, after optional family routing.
  let providerName = req.provider as string | undefined;
  if (!providerName && body?.model) {
    const parts = body.model.split(",");
    if (parts.length > 1) {
      providerName = parts[0];
      body.model = parts.slice(1).join(",");
    }
  }
  // If still no provider (e.g. Codex sends a CCR alias without comma), try
  // resolving via the provider service's model routes which index by model name.
  let provider = providerName
    ? fastify.providerService.getProvider(providerName)
    : undefined;
  if (!provider && body?.model) {
    const route = fastify.providerService.resolveModelRoute(body.model);
    if (route) {
      provider = route.provider;
      body.model = route.targetModel;
    }
  }
  // Last resort: use the Router's default config to resolve the model.
  // This handles Codex-style aliases that don't match any registered model
  // directly but can be mapped via family/default routing.
  if (!provider && body?.model) {
    const routerConfig = fastify.configService.get("Router");
    const defaultRoute = routerConfig?.default;
    if (defaultRoute && defaultRoute.includes(",")) {
      const [pName, ...mParts] = defaultRoute.split(",");
      const p = fastify.providerService.getProvider(pName);
      if (p) {
        provider = p;
        body.model = mParts.join(",");
      }
    }
  }

  // Save original model BEFORE provider resolution mutates body.model (below).
  // modelProviderMiddleware may already have set req.originalModel for /v1/messages,
  // but for /v1/responses (Codex) the middleware doesn't run.
  if (!(req as any).originalModel) {
    (req as any).originalModel = body?.model;
  }

  // A configured family/default can also point back to the managed preset.
  if (isChat && provider && isLoopbackPreset(provider)) {
    throw createApiError("The managed CCR preset cannot be a Chat upstream", 400, "invalid_route");
  }
  if (!provider) {
    // providerName is undefined exactly when routing could not resolve ANY
    // candidate (e.g. the config lost its providers); interpolating it produced
    // the baffling "Provider 'undefined' not found".
    throw createApiError(
      providerName
        ? `Provider '${providerName}' not found`
        : `No upstream route configured for model '${body?.model ?? "unknown"}'`,
      404,
      "provider_not_found"
    );
  }

  // Expose provider name on the request so downstream hooks (onResponse in
  // server/index.ts) can record it for usage stats and health tracking.
  // This is especially important for /v1/responses where modelProviderMiddleware
  // does not run.
  (req as any).provider = provider.name || providerName;

  // Detect if this is a codex client hitting /v1/messages. Codex sometimes
  // switches from /v1/responses to /v1/messages mid-session. When that happens
  // the Anthropic transformer runs (endpoint = /v1/messages), but the response
  // needs to be converted to Responses API format for codex to parse it.
  // We flag the request so processResponseTransformers can apply the conversion.

  const isCodexOnMessagesEndpoint =
    transformer.endPoint === "/v1/messages" &&
    codexDetected;

  // DEBUG: Set a response header to verify codex detection
  if (codexDetected) {
    reply.header("X-Codex-Detected", "true");
  }
  if (isCodexOnMessagesEndpoint) {
    reply.header("X-Codex-On-Messages", "true");
  }

  // Store codex flags on the request so handleFallback can propagate them
  (req as any).isCodexOnMessagesEndpoint = isCodexOnMessagesEndpoint;

  // Both family routes skip Agy before dispatch because its plugin disables
  // fallback. An explicit Agy route may use its caller-tool bridge.
  const familyUsesTools = CCR_FAMILY_ALIAS.test((req as any).originalModel) &&
    (isChat
      ? chatUsesTools(body)
      : transformer.endPoint === "/v1/messages"
        ? anthropicUsesTools(body) || chatUsesTools(body)
        : false);
  if (familyUsesTools && isAgyRoute(provider, body.model, fastify.pluginRegistry)) {
    // The plugin disables fallback when entered. Skip it before an attempt exists.
    const result = await handleFallback(req, reply, fastify, transformer, undefined, familyUsesTools);
    if (result) return result;
    throw createApiError("No configured route supports this tool request", 400, "agy_unsupported_request");
  }

  try {
    // Safety net: convert any Responses API (Codex) body that was not already
    // normalized above (idempotent — the guard is false once converted).
    if (transformer.endPoint === "/v1/responses" && body.input && !body.messages) {
      normalizeResponsesBody(body);
    }

    // One shared transformer context per request. Provider transformers stash
    // request-phase state on it (e.g. provider-plugin tool-name maps and the
    // client's original stream flag) that the response-phase transformers of
    // the SAME request must see; building a fresh object per phase silently
    // drops that state.
    const transformerContext: any = {
      req,
      isCodexOnMessagesEndpoint,
      // Which wire format the CLIENT of this attempt expects (client, not
      // upstream): the Responses transformer uses it to choose between native
      // pass-through and conversion into the unified Chat/Anthropic shape.
      responseTargetFormat: resolveClientResponseFormat(req, transformer, codexDetected),
      pluginRegistry: fastify.pluginRegistry,
    };

    // Process request transformer chain
    const { requestBody, config, bypass } = await processRequestTransformers(
      body,
      provider,
      transformer,
      req.headers,
      transformerContext
    );

    // Hoist system messages to the front of the messages array and dedupe exact
    // repeats. OpenAI-compatible providers (DeepSeek V4, GLM, vLLM) require the
    // [system, user, assistant] order; placing system after user/assistant can
    // produce garbled output. Deduping also keeps the leading prefix stable for
    // upstream prompt caching when Claude Code appends identical reminder system
    // messages every few turns. Note: a genuinely new (non-duplicate) system
    // reminder still shifts the front block and busts the cache — we mitigate that
    // separately by stripping Claude Code's dynamic attribution header on takeover.
    if (requestBody?.messages && !bypass && !(req as any).isTargetAnthropic) {
      const msgs = requestBody.messages;
      const seenSystem = new Set<string>();
      const systemMsgs: any[] = [];
      const otherMsgs: any[] = [];
      for (const message of msgs) {
        if (message?.role !== "system") {
          otherMsgs.push(message);
          continue;
        }
        const key = JSON.stringify(message.content ?? "");
        if (!seenSystem.has(key)) {
          seenSystem.add(key);
          systemMsgs.push(message);
        }
      }
      if (systemMsgs.length > 0 && otherMsgs.length > 0) {
        requestBody.messages = [...systemMsgs, ...otherMsgs];
      }
    }

    // Send request to LLM provider
    const response = await sendRequestToProvider(
      requestBody,
      config,
      provider,
      fastify,
      bypass,
      transformer,
      transformerContext
    );

    // Capture rate limit headers from upstream response
    try {
      if (provider?.baseUrl && response?.headers) {
        captureRateLimitHeaders(providerName, provider.baseUrl, response.headers);
      }
    } catch { /* Header accounting is best effort. */ }

    // Process response transformer chain
    let finalResponse = await processResponseTransformers(
      requestBody,
      response,
      provider,
      transformer,
      bypass,
      transformerContext
    );

    finalResponse = await validateStreamingResponse(body, finalResponse, provider.name || providerName, req.chatCompletionCapture);

    const result = formatResponse(finalResponse, reply, body, fastify);

    try {
      const model = body.model || (req as any).originalModel;
      if (!req.chatCompletionCapture && providerName && model) {
        getHealthStore().recordSuccess(providerName, model);
      }
    } catch { /* Preserve the successful response if accounting fails. */ }

    return result;
  } catch (error: any) {
    // Routing, tool-choice, and terminal chat errors cannot be recovered by replay.
    if (error instanceof ProjectRoutingError || error?.code === "invalid_gemini_tool_choice" || (isChat && isTerminalChatError(error))) {
      throw error;
    }
    // Double-check: retry the same model once before falling back.
    // Transient provider errors (network jitter, momentary overload, empty SSE)
    // often resolve on a second attempt, avoiding unnecessary model switches.
    // Provider-plugin pool/terminal failures already exhausted their bounded
    // account budget (a classified nonRetryable error records the terminal
    // budget through rememberPluginFailure — the generic seam semantics that
    // replaced the per-provider inline checks); generic transient errors
    // (5xx/empty stream/network) keep one retry.
    const terminalPluginFailure = rememberPluginFailure(req, fastify.pluginRegistry.getManagedRuntimeFor(provider), error, provider, body.model);
    // A terminal reauthentication challenge may follow a failed send whose
    // delivery is unknown. Do not replay that generation via another channel.
    if (isChat && terminalPluginFailure && error.statusCode === 401) {
      (req as any).__fallbackExhausted = true;
      throw error;
    }
    if (!terminalPluginFailure && !(req as any).__retryAttempted) {
      (req as any).__retryAttempted = true;
      try {
        return await handleTransformerEndpoint(req, reply, fastify, transformer);
      } catch (retryError: any) {
        // If the recursive call already tried fallback and it failed,
        // re-throw immediately — don't try fallback a second time.
        if ((req as any).__fallbackExhausted || (isChat && isTerminalChatError(retryError))) {
          throw retryError;
        }
        error = retryError;
      }
    }
    // Handle fallback for any request error (timeout, network, API errors)
    const fallbackResult = await handleFallback(req, reply, fastify, transformer, error, familyUsesTools);
    if (fallbackResult) {
      return fallbackResult;
    }
    (req as any).__fallbackExhausted = true;
    throw error;
  }
}

/**
 * Validate streaming responses have data before forwarding.
 * When GLM/Zhipu returns an empty 200 SSE (e.g. rate-limited or overloaded),
 * the Anthropic-transformed stream lacks message_start, causing Claude Code's
 * SDK to report "empty or malformed response". We detect this early and throw
 * so fallback can try the current model again or move to the next model.
 */
async function validateStreamingResponse(
  body: any,
  finalResponse: any,
  providerName?: string,
  chat?: ChatCompletionCapture
): Promise<any> {
  if (!finalResponse?.body) {
    return finalResponse;
  }
  // Judge by what the response actually IS, not by what the client asked for:
  // a non-streaming request still comes back as an SSE body (the Anthropic
  // transport emits event:/data: frames either way), so gating on body.stream
  // let an empty non-streaming answer through as a 200 success — the exact
  // "output 0 but status green" shape.
  const contentType = finalResponse.headers?.get?.("content-type") ?? "";
  const isEventStream = contentType.includes("text/event-stream");
  if (!isEventStream && !body?.stream) {
    return finalResponse;
  }

  const reader = finalResponse.body.getReader();
  const decoder = new TextDecoder();
  // Accumulate across chunks before judging: the first chunk may be empty, an
  // SSE comment heartbeat (": ping"), or a partial "ev" fragment of the first
  // event. A single read would misjudge a healthy stream as data-less.
  const firstChunks: Uint8Array[] = [];
  let accText = "";
  for (let i = 0; i < 8; i++) {
    const result = await reader.read();
    if (result.done) {
      break;
    }
    if (result.value) {
      firstChunks.push(result.value);
      accText += decoder.decode(result.value, { stream: true });
    }
    // Stop once we have a real data line to judge on.
    if (accText.split("\n").some((line) => line.startsWith("data:"))) {
      break;
    }
  }
  accText += decoder.decode();

  if (firstChunks.length === 0) {
    reader.releaseLock();
    throw createApiError(
      `Provider returned empty streaming response from ${providerName}`,
      400,
      "provider_response_error"
    );
  }

  if (accText.includes("event: error")) {
    reader.releaseLock();
    if (chat) {
      chat.streamError = true;
      chat.rateLimited = isRateLimitMessage(200, accText);
    }
    const errMsg = accText.length < 500 ? accText : accText.slice(0, 500);
    throw createApiError(
      `Provider ${providerName} returned error in SSE stream: ${errMsg}`,
      400,
      "provider_response_error"
    );
  }

  const dataLines = accText.split('\n').filter(
    (line: string) => line.startsWith('data:') && line.trim().length > 5
  );
  if (dataLines.length === 0) {
    reader.releaseLock();
    const preview = accText.length < 500 ? accText : accText.slice(0, 500);
    throw createApiError(
      `Provider ${providerName} returned streaming response with no SSE data lines: ${preview}`,
      400,
      "provider_response_error"
    );
  }

  const remainingStream = new ReadableStream({
    start: (controller) => {
      for (const chunk of firstChunks) {
        controller.enqueue(chunk);
      }
      const pump = () => {
        reader.read().then(({ done, value }) => {
          if (done) {
            controller.close();
          } else {
            controller.enqueue(value);
            pump();
          }
        }).catch((err) => controller.error(err));
      };
      pump();
    },
    cancel: () => {
      reader.cancel();
    },
  });

  // An HTTP 200 answer that ends without opening any content block is an upstream
  // failure, not a successful empty turn. Decide it HERE, before the caller
  // records a success: throwing sends this request into the same-model retry and
  // then the fallback chain instead of forwarding "no response" and keeping the
  // unhealthy model in rotation. A healthy answer is released as soon as its
  // first content block arrives (with a hard byte and time ceiling), so this
  // never delays or buffers a real stream.
  const probe = await probeAnswer(remainingStream);
  if (probe.verdict === "empty") {
    throw createApiError(
      `Provider ${providerName} returned an empty answer (200 with no content blocks)`,
      400,
      "provider_response_error"
    );
  }

  return new Response(rebuildAnswerStream(probe.chunks, probe.rest), {
    headers: finalResponse.headers,
    status: finalResponse.status,
    statusText: finalResponse.statusText,
  });
}

/**
 * Handle fallback logic when request fails
 * Tries each fallback model in sequence until one succeeds
 * Skips models in fail pool (open state), uses half-open models as lower priority
 */
async function handleFallback(
  req: FastifyRequest,
  reply: FastifyReply,
  fastify: FastifyInstance,
  transformer: any,
  error: any,
  familyUsesTools: boolean
): Promise<any> {
  const scenarioType = (req as any).scenarioType || 'default';
  const familyFallback = (req as any).familyFallback;
  const modelFamily = (req as any).modelFamily;
  // Prefer the project-aware fallback config resolved by router() so that
  // per-project Router.fallback overrides (and the enableFallback gate below)
  // are honored instead of always falling back to the global config.
  // In strict project mode, fallback must come ONLY from the project Router
  // (req.fallbackConfig). If the project has no fallback, req.fallbackConfig
  // is undefined and no fallback is available — global fallback must NOT be
  // inherited.
  const globalFallback = (req as any).strictProjectRouting
    ? (req as any).fallbackConfig
    : (req as any).fallbackConfig ?? fastify.configService.get<any>('fallback');
  const healthStore = getHealthStore();

  const originalProvider = req.provider || "";
  const originalModel = (req.body as any).model || "";
  const attemptedFallbacks = new Set<string>();

  // Hoisted so the fallback-success path below (which calls forceOpen) can skip
  // forceOpen for rate-limit errors — markRateLimited already set rateLimitUntil,
  // and forceOpen would delete it.
  const isRateLimit = error?.statusCode === 429 ||
    error?.isRateLimit === true ||
    (error?.rawBody && isRateLimitError(error.rawBody)) ||
    (error?.message && isRateLimitError(error.message));

  if (originalProvider && originalModel) attemptedFallbacks.add(`${originalProvider},${originalModel}`);
  if (error && originalProvider && originalModel) {
    // Provider plugins own their precise account/model cooldowns (booked by
    // the managed runtime's own credential store before this point); the
    // shared health store isolates generically: classified 429s via the
    // rate-limit branch, everything else via the failure threshold.
    if (isRateLimit) {
      // Use markRateLimited for rate-limit errors instead of recordFailure
      // so the model is immediately isolated (bypassing the 3-failure threshold)
      // and auto-recovers after a cooldown period.
      healthStore.markRateLimited(originalProvider, originalModel, 120, error?.message);
      req.log.warn(`Primary model ${originalProvider},${originalModel} rate-limited, will try fallbacks`);
    } else {
      healthStore.recordFailure(originalProvider, originalModel, error?.message);
    }

    if (req.chatCompletionCapture) delete req.chatCompletionCapture.unbookedAttempt;
    // Record failed primary model attempt in usage stats
    fastify.recordUsage?.({
      provider: originalProvider,
      model: originalModel,
      originalModel: (req as any).originalModel || originalModel,
      scenarioType,
      modelFamily: (req as any).modelFamily,
      errorMessage: error?.message || String(error),
      sessionId: (req as any).sessionId || (req as any).usageSessionId || req.id,
      stream: (req.body as any).stream,
      // inputTokens is the router's tokenCount for non-Chat turns — an estimate.
      // Deliberately NOT labelled usageEstimated: the ROUTER-DERIVED label is
      // success-only, and failed rows enter no token sum (see request-pipeline
      // inputIsRouterEstimate; a provider-reported estimate is not gated on the
      // record's status — though a hard HTTP failure suppresses it too — which is
      // why the scope is stated per-label, not per-column).
      // Do not "fix" this asymmetry here — widen estimatedCount consciously instead.
      inputTokens: req.chatCompletionCapture ? 0 : (req as any).tokenCount || 0,
      req,
    });
  }

  // Check if fallback is enabled (default: false - disabled when not set).
  // Use the project-aware flag set by router(); fall back to the global
  // config for requests that didn't go through router().
  const enableFallback = (req as any).enableFallback ?? (fastify.configService.get<any>('Router')?.enableFallback === true);
  if (!enableFallback) {
    req.log.info(`Fallback disabled by configuration, skipping fallback attempts`);
    return null;
  }

  const parseFallbackModel = (fallbackModel: string) => {
    const [provider, ...modelParts] = fallbackModel.split(',');
    const providerName = provider?.trim();
    const model = modelParts.join(',').trim();

    if (!providerName || !model) {
      return null;
    }

    return {
      provider: providerName,
      model,
      key: `${providerName},${model}`,
    };
  };

  const fallbackStages: Array<{ name: string; models: string[] }> = [];
  if (modelFamily) {
    const familyScenarioFallback = familyFallback?.[scenarioType];
    if (Array.isArray(familyScenarioFallback) && familyScenarioFallback.length > 0) {
      fallbackStages.push({
        name: `${modelFamily}/${scenarioType}`,
        models: familyScenarioFallback,
      });
    } else {
      // In strict project mode there is no global fallback to try.
      const strictProject = (req as any).strictProjectRouting;
      req.log.warn(
        `No ${modelFamily} fallback configured for ${scenarioType}; ${
          strictProject ? 'no project fallback available' : 'will try global fallback'
        }`
      );
    }
  }

  if (Array.isArray(globalFallback?.[scenarioType]) && globalFallback[scenarioType].length > 0) {
    fallbackStages.push({
      name: `global/${scenarioType}`,
      models: globalFallback[scenarioType],
    });
  }

  // Safety net: if request contains images but no fallback was found for the
  // current scenarioType, also try fallback.image. This covers edge cases
  // where scenarioType wasn't set to 'image' by the router.
  if (fallbackStages.length === 0 && scenarioType !== 'image') {
    const body = req.body as any;
    const hasImages = body?.messages?.some(
      (msg: any) =>
        msg.role === "user" &&
        Array.isArray(msg.content) &&
        msg.content.some(
          (item: any) =>
            item.type === "image" ||
            item.type === "image_url" ||
            (Array.isArray(item?.content) &&
              item.content.some(
                (sub: any) => sub.type === "image" || sub.type === "image_url"
              ))
        )
    );
    if (hasImages && Array.isArray(globalFallback?.image) && globalFallback.image.length > 0) {
      req.log.info(`No fallback for scenario '${scenarioType}', but request has images — trying fallback.image`);
      fallbackStages.push({
        name: 'global/image (auto-detected)',
        models: globalFallback.image,
      });
    }
  }

  if (fallbackStages.length === 0) {
    return null;
  }

  const totalFallbacks = fallbackStages.reduce((total, stage) => total + stage.models.length, 0);
  req.log.warn(`Request failed for ${scenarioType}, trying ${totalFallbacks} fallback models across ${fallbackStages.length} fallback stage(s)`);

  let lastFallbackError;
  for (const fallbackStage of fallbackStages) {
    req.log.info(`Trying ${fallbackStage.name} fallback stage with ${fallbackStage.models.length} models`);

    // Try each fallback model in configured order, skipping open (fail pool) models
    for (const fallbackModel of fallbackStage.models) {
      const fallbackRoute = parseFallbackModel(fallbackModel);
      if (!fallbackRoute) {
        req.log.warn(`Fallback model '${fallbackModel}' is invalid, skipping`);
        continue;
      }

      if (attemptedFallbacks.has(fallbackRoute.key)) {
        continue;
      }
      attemptedFallbacks.add(fallbackRoute.key);

      // Resolve the fallback model against the live provider registry early so
      // both the success and error paths use the same canonical values.
      // IMPORTANT: use providerService.getProviders() (registered LLMProvider[]
      // with the `baseUrl` field) rather than configService.get("providers")
      // (raw ConfigProvider[] with `api_base_url`). sendRequestToProvider below
      // reads provider.baseUrl to build the upstream URL — a ConfigProvider has
      // no baseUrl, so new URL(undefined) throws "Invalid URL" for every
      // fallback model. router.ts can use the raw array because it only reads
      // name/models/enabled, never baseUrl.
      const providers = fastify.providerService.getProviders();
      const configuredFallback = findProviderModel(
        providers,
        fallbackRoute.provider,
        fallbackRoute.model
      );
      if (!configuredFallback || (transformer.endPoint === "/v1/chat/completions" && isLoopbackPreset(configuredFallback.provider))) {
        req.log.warn(`Fallback model ${fallbackModel} is not configured or provider is disabled, skipping`);
        continue;
      }

      // Shorthand aliases used throughout the try/catch
      const fbProviderName = configuredFallback.provider.name;
      const fbModel = configuredFallback.model;

      if (familyUsesTools && isAgyRoute(configuredFallback.provider, fbModel, fastify.pluginRegistry)) continue;

      // Skip if model is in fail pool (open state)
      if (!healthStore.isAvailable(fbProviderName, fbModel, configuredFallback.provider.apiKey?.startsWith("ccr-managed-") === true)) {
        req.log.warn(`Fallback model ${fallbackModel} unavailable (fail pool), skipping`);
        continue;
      }

      const fallbackRuntime = fastify.pluginRegistry.getManagedRuntimeFor(configuredFallback.provider);
      // Provider-scoped: one runtime may own several independent managed
      // providers (e.g. per-site subscriptions); a terminal failure of one
      // site's provider must never skip another site's fallback entry.
      if (fallbackRuntime && pluginTerminalFailure(req, fallbackRuntime, { name: fbProviderName }, fbModel)) continue;
      let fallbackError: any;
      for (let attempt = 1; attempt <= 2; attempt++) {
        if (req.chatCompletionCapture) delete req.chatCompletionCapture.unbookedAttempt;
        try {
          req.log.info(`Trying fallback model: ${fbProviderName},${fbModel}${attempt > 1 ? " (retry)" : ""}`);

          // Update request with fallback model
          const newBody = { ...(req.body as any) };
          newBody.model = fbModel;

          // The fallback attempt runs against a COPY of the request below, while
          // the onResponse verdict reads the ORIGINAL one. Clear the streaming
          // verdict state on the original here, or a previous provider's error
          // frame would veto a turn this provider actually completed.
          resetStreamVerdictState(req);

          // Create new request object with updated provider and body
          const newReq = {
            ...req,
            provider: fbProviderName,
            body: newBody,
          };

          const provider = configuredFallback.provider;

          // One shared transformer context per fallback attempt (same reason
          // as the primary path): request-phase state must reach the
          // response-phase transformers of the same attempt.
          const fbContext: any = {
            pluginRegistry: fastify.pluginRegistry,
            req: newReq,
            isCodexOnMessagesEndpoint: (req as any).isCodexOnMessagesEndpoint || false,
            responseTargetFormat: resolveClientResponseFormat(
              newReq,
              transformer,
              (newReq as any).codexDetected === true
            ),
          };

          // Process request transformer chain
          const { requestBody, config, bypass } = await processRequestTransformers(
            newBody,
            provider,
            transformer,
            req.headers,
            fbContext
          );

          // Send request to LLM provider
          const response = await sendRequestToProvider(
            requestBody,
            config,
            provider,
            fastify,
            bypass,
            transformer,
            fbContext
          );

          // Capture rate limit headers from upstream response
          try {
            if (provider?.baseUrl && response?.headers) {
              captureRateLimitHeaders(fbProviderName, provider.baseUrl, response.headers);
            }
          } catch { /* Header accounting is best effort. */ }

          // Process response transformer chain — propagate codex flags so the
          // fallback response also gets Responses API conversion when needed.
          let finalResponse = await processResponseTransformers(
            requestBody,
            response,
            provider,
            transformer,
            bypass,
            fbContext
          );
          finalResponse = await validateStreamingResponse(newBody, finalResponse, fbProviderName, req.chatCompletionCapture);

          req.log.info(`Fallback model ${fbProviderName},${fbModel} succeeded`);

          // Record success for the fallback model
          if (!req.chatCompletionCapture) healthStore.recordSuccess(fbProviderName, fbModel);

          // Promote the fallback model globally for this primary + scenario
          // This ensures all clients skip the failing primary until TTL expires.
          // In strict project mode, skip global promotion so project requests
          // don't pollute the global promotion store and vice versa.
          if (error && originalProvider && originalModel && !(req as any).strictProjectRouting) {
            const fallbackPromotion = getFallbackPromotionStore();
            fallbackPromotion.promote(
              originalProvider,
              originalModel,
              scenarioType,
              fbProviderName,
              fbModel
            );
            req.log.info(`Promoted fallback model ${fbProviderName},${fbModel} for ${originalProvider},${originalModel}:${scenarioType}`);

            // Immediately mark the original model as unavailable so routing skips it
            // even when promotion TTL expires or is cleared.
            // SKIP forceOpen for rate-limit errors — markRateLimited was already called
            // above and set rateLimitUntil; forceOpen would delete that cooldown timestamp.
            if (!isRateLimit) {
              healthStore.forceOpen(originalProvider, originalModel, error?.message);
              req.log.info(`Marked original model ${originalProvider},${originalModel} as unavailable`);
            } else {
              req.log.info(`Rate-limited original model ${originalProvider},${originalModel} already marked unavailable with cooldown`);
            }
          }

          // Write back to original req so onResponse hook records correct provider/model
          req.sourceInputUsage = newReq.sourceInputUsage;
          // The attempt that served the answer owns the verdict: its conversion
          // wrote the streaming markers to newReq, not to req.
          adoptStreamVerdictState(req, newReq);
          req.provider = fbProviderName;
          req.body = newBody;

          // Concurrency-priority mode: rebind the session to the fallback model
          // that just succeeded, so subsequent requests in this session stick to
          // it (and the in-flight lease follows the new model). No-op when the
          // request did not participate in concurrency-priority routing.
          if (error) rebindSessionModel(req, `${fbProviderName},${fbModel}`);

          // Format and return response
          return formatResponse(finalResponse, reply, newBody, fastify);
        } catch (error: any) {
          if (error?.code === "invalid_gemini_tool_choice" || (transformer.endPoint === "/v1/chat/completions" && isTerminalChatError(error))) {
            throw error;
          }
          fallbackError = error;
          // A classified nonRetryable plugin failure never restarts its
          // account-pool attempt budget on a fallback retry.
          if (rememberPluginFailure(req, fallbackRuntime, error, { name: fbProviderName }, fbModel)) break;
          if (attempt === 1) {
            req.log.warn(`Fallback model ${fbProviderName},${fbModel} failed, retrying once: ${error.message}`);
            continue;
          }
        }
      }

      lastFallbackError = fallbackError;
      healthStore.recordFailure(fbProviderName, fbModel, fallbackError?.message);
      req.log.warn(`Fallback model ${fbProviderName},${fbModel} failed after retry: ${fallbackError?.message}`);

      if (req.chatCompletionCapture) delete req.chatCompletionCapture.unbookedAttempt;
      // Record failed fallback attempt in usage stats
      fastify.recordUsage?.({
        provider: fbProviderName,
        model: fbModel,
        originalModel: (req as any).originalModel || originalModel || (req.body as any).model,
        scenarioType,
        modelFamily: (req as any).modelFamily,
        errorMessage: fallbackError?.message || String(fallbackError),
        sessionId: (req as any).sessionId || (req as any).usageSessionId || req.id,
        stream: (req.body as any).stream,
        // Same as the primary-attempt record above: tokenCount estimate for non-Chat,
        // deliberately unlabelled (the router-derived label is success-only).
        inputTokens: req.chatCompletionCapture ? 0 : (req as any).tokenCount || 0,
        req,
      });

      continue;
    }
  }

  req.log.error(`All fallback models failed for ${scenarioType}`);
  if (!error && lastFallbackError) throw lastFallbackError;
  return null;
}

/**
 * Process request transformer chain
 * Sequentially execute transformRequestOut, provider transformers, model-specific transformers
 * Returns processed request body, config, and flag indicating whether to skip transformers
 */
async function processRequestTransformers(
  body: any,
  provider: any,
  transformer: any,
  headers: any,
  context: any
) {
  // A managed marker is not a credential. Hard-cut external plugins must fail
  // closed if absent/disabled; never send their marker to an upstream through
  // the ordinary-provider path (configuration and credential files stay intact).
  if (typeof provider.apiKey === "string" && provider.apiKey.startsWith("ccr-managed-") &&
      !context.pluginRegistry.getManagedRuntimeFor(provider)) {
    throw createApiError("Provider plugin missing or disabled; install and enable its provider plugin.", 503, "plugin_missing");
  }
  context.clientEndpoint = transformer.endPoint;
  const managedRequest = { model: body.model, provider, requestState: {} };
  const runtime = context.pluginRegistry.getManagedRuntimeFor(provider);
  if (runtime) {
    // Keyed by (runtime, provider): a terminal on one managed subscription
    // must not short-circuit a sibling provider served by the same runtime.
    const terminal = pluginTerminalFailure(context.req, runtime, provider, body.model);
    if (terminal) throw terminal;
    // Run before any transformer can refresh credentials or contact upstream.
    await runtime.ensureUsable?.(managedRequest);
  }
  // Deep clone the request body to preserve original messages for caching
  // and to ensure thinking blocks are not lost when switching between models
  let requestBody = JSON.parse(JSON.stringify(body));
  // The JSON clone deliberately omits internal symbols. Restore tool ownership
  // for this attempt without exposing it in any provider’s JSON payload.
  if (Array.isArray(body.tools)) {
    body.tools.forEach((tool: UnifiedTool, index: number) => {
      if (tool?.[builtinWebSearch]) requestBody.tools[index][builtinWebSearch] = true;
    });
  }

  // Normalize per-request "cch=xxx;" hash in billing header system messages.
  // Claude Code injects a rotating hash (cch=...) that changes every request,
  // breaking prompt cache prefix matching on upstream providers like GLM.
  // Keep the field shape but replace the value with a stable token.
  // Must run BEFORE transformers which may restructure system into messages.
  const sys = requestBody?.system;
  if (typeof sys === "string" && sys.includes("cch=")) {
    requestBody.system = sys.replace(/cch=[^;]+;?/g, "cch=ccr-stable;");
  } else if (Array.isArray(sys)) {
    for (let i = 0; i < sys.length; i++) {
      const item = sys[i];
      const t = typeof item === "string" ? item : (item?.text ?? "");
      if (t.includes("cch=")) {
        const cleaned = t.replace(/cch=[^;]+;?/g, "cch=ccr-stable;");
        if (typeof item === "string") {
          sys[i] = cleaned;
        } else if (typeof item?.text === "string") {
          item.text = cleaned;
        }
      }
    }
  }

  // Preserve the dispatched catalog model before a transformer builds a wire envelope.
  let config: any = { __ccrManagedRequest: managedRequest };
  let bypass = false;

  // Check if transformers should be bypassed (passthrough mode)
  bypass = shouldBypassTransformers(provider, transformer, body);

  if (bypass) {
    if (headers instanceof Headers) {
      headers.delete("content-length");
    } else {
      delete headers["content-length"];
    }
    config.headers = headers;
  }

  // Execute transformer's transformRequestOut method
  if (!bypass && typeof transformer.transformRequestOut === "function") {
    const transformOut = await transformer.transformRequestOut(requestBody);
    if (transformOut.body) {
      requestBody = transformOut.body;
      config = { ...config, ...transformOut.config };
    } else {
      requestBody = transformOut;
    }
  }

  // Execute provider-level transformers
  if (!bypass && provider.transformer?.use?.length) {
    for (const providerTransformer of provider.transformer.use) {
      if (
        !providerTransformer ||
        typeof providerTransformer.transformRequestIn !== "function"
      ) {
        continue;
      }
      const transformIn = await providerTransformer.transformRequestIn(
        requestBody,
        provider,
        context
      );
      if (transformIn.body) {
        requestBody = transformIn.body;
        config = { ...config, ...transformIn.config };
      } else {
        requestBody = transformIn;
      }
    }
  }

  // Execute model-specific transformers
  if (!bypass && provider.transformer?.[body.model]?.use?.length) {
    for (const modelTransformer of provider.transformer[body.model].use) {
      if (
        !modelTransformer ||
        typeof modelTransformer.transformRequestIn !== "function"
      ) {
        continue;
      }
      const transformIn = await modelTransformer.transformRequestIn(
        requestBody,
        provider,
        context
      );
      // A model-level native Anthropic transformer returns a body/header envelope.
      if (context.anthropicChat && transformIn.body) {
        requestBody = transformIn.body;
        config = { ...config, ...transformIn.config };
      } else {
        requestBody = transformIn;
      }
    }
  }

  return { requestBody, config, bypass };
}

/**
 * Clear the per-attempt streaming verdict markers the Anthropic conversion
 * writes and the onResponse hook reads. Called at the FALLBACK boundary: the
 * next attempt is spread onto a COPY of this request, so an attempt that skips
 * the conversion entirely (transformer bypass) never runs the code that would
 * reset these, and would otherwise be judged by the PREVIOUS provider's error
 * frame. Retries inside one provider are covered by the reset at the top of
 * transformResponseIn instead.
 */
function resetStreamVerdictState(req: any): void {
  if (!req) return;
  req.sseError = undefined;
  req.sseErrorAfterCleanFinish = false;
  req.inputUsageSynthesized = false;
  req.contentDelivered = false;
}

/**
 * Carry the ADOPTED attempt's streaming verdict onto the request the onResponse
 * hook reads. A fallback runs its response transformers against a spread COPY
 * (`newReq`) while the verdict, the health bookkeeping and the usage row are all
 * computed from the ORIGINAL request. Without this write-back a fallback whose
 * own stream truncated is booked as a success, because the original never sees
 * the error frame, the delivery stamp or the synthesised-input marker.
 */
function adoptStreamVerdictState(target: any, attempt: any): void {
  if (!target || !attempt) return;
  target.sseError = attempt.sseError;
  target.sseErrorAfterCleanFinish = attempt.sseErrorAfterCleanFinish;
  target.contentDelivered = attempt.contentDelivered;
  target.inputUsageSynthesized = attempt.inputUsageSynthesized;
}

/**
 * Determine if transformers should be bypassed (passthrough mode)
 * Skip other transformers when provider only uses one transformer and it matches the current one
 */
function shouldBypassTransformers(
  provider: any,
  transformer: any,
  body: any
): boolean {
  // If the target API is OpenAI-compatible (/v1/chat/completions) but the system field
  // is an object array (Anthropic format), we must process the request through
  // transformers to convert system array into messages[0] with role=system.
  // Without this conversion, the system prompt is silently dropped by the
  // OpenAI-compatible API, which prevents prefix-based prompt caching.
  if (transformer.endPoint === "/v1/chat/completions" && Array.isArray(body?.system)) {
    return false;
  }

  return (
    provider.transformer?.use?.length === 1 &&
    provider.transformer.use[0].name === transformer.name &&
    (!provider.transformer?.[body.model]?.use.length ||
      (provider.transformer?.[body.model]?.use.length === 1 &&
        provider.transformer?.[body.model]?.use[0].name === transformer.name))
  );
}

/**
 * Stamp a canonical upstream session-affinity carrier from the client's
 * validated stableSessionId. LiteLLM reads x-litellm-session-id (its generic
 * x-<vendor>-session-id scan ignores x-session-affinity), so this is what
 * groups a whole conversation's spend logs under one session id instead of
 * a fresh trace id per request.
 *
 * Scoped to pi deliberately: only pi sessions advertise their id through the
 * managed session-affinity header, so only that value is safe to publish as a
 * conversation identity upstream. Claude Code/ZCode/Qwen session ids stay
 * internal (they are derived from transcripts and are not the client's own
 * advertised identity), and forwarding them would leak internal identifiers to
 * providers that have no relationship to the local session store.
 * applyClientAdapter already strips the client's raw carriers, so no passthrough
 * value can shadow this one; we still delete any conflicting case variants to
 * guarantee the stable id wins. Mutates headers in place.
 */
export function stampUpstreamSessionId(
  headers: Record<string, string>,
  req: any
): void {
  if (req?.clientType !== "pi") {
    return;
  }
  const stableSessionId = req?.clientContext?.stableSessionId;
  if (typeof stableSessionId !== "string" || !stableSessionId) {
    return;
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === "x-litellm-session-id") {
      delete headers[key];
    }
  }
  headers["x-litellm-session-id"] = stableSessionId;
}

type ClientResponseFormat = "responses" | "chat" | "anthropic";

/**
 * Which protocol the CLIENT of this attempt expects. Codex clients get native
 * Responses on every endpoint EXCEPT /v1/messages, where the Anthropic endpoint
 * bridges them: the upstream Responses stream must first become the unified
 * Chat shape so AnthropicTransformer.transformResponseIn can render it, and
 * processResponseTransformers then converts that Anthropic SSE back to
 * Responses for the codex client (isCodexOnMessagesEndpoint). Returning
 * "responses" there left the native stream untouched, AnthropicTransformer
 * parsed it as Chat chunks with no choices, and the codex client received an
 * empty Responses answer. /v1/messages clients get the unified Chat shape
 * converted from Anthropic on the way out; everything else speaks Chat.
 */
function resolveClientResponseFormat(
  req: any,
  transformer: any,
  codexDetected: boolean
): ClientResponseFormat {
  const stored = (req as any).codexDetected ?? codexDetected;
  if (stored && transformer?.endPoint !== "/v1/messages") return "responses";
  return transformer?.endPoint === "/v1/messages" ? "anthropic" : "chat";
}

/**
 * Detect if the request comes from a codex (OpenAI Codex CLI) client.
 * Codex sometimes switches from /v1/responses to /v1/messages mid-session,
 * so we need to detect it regardless of which endpoint it hits.
 */
function isCodexClient(req: any): boolean {
  if (req.clientType) {
    return req.clientType === "codex";
  }

  const headers = req.headers || {};
  const billingHeader = headers["x-anthropic-billing-header"] || "";
  if (typeof billingHeader === "string" && billingHeader.includes("cc_version=")) {
    return false;
  }

  const userAgent = headers["user-agent"] || "";
  if (typeof userAgent === "string" && /codex/i.test(userAgent)) {
    return true;
  }

  const pathname = req.pathname || req.url || "";
  if (typeof pathname === "string" && pathname.split("?", 1)[0].endsWith("/v1/responses")) {
    return true;
  }

  const originalModel = req.originalModel || req.body?.model || "";
  return typeof originalModel === "string" &&
    originalModel.toLowerCase() === "ccr-codex";
}

/**
 * Send request to LLM provider
 * Handle authentication, build request config, send request and handle errors
 */
/** Dispatch to one provider: a managed runtime's bounded dispatchRequest owns
 * any multi-attempt loop (e.g. rotating local credentials); everything else is
 * a single ordinary attempt. */
async function sendRequestToProvider(
  requestBody: any, config: any, provider: any, fastify: FastifyInstance,
  bypass: boolean, transformer: any, context: any
): Promise<Response> {
  // Runtime-owned bounded dispatch (docs/design/provider-plugins.md §2.2): a
  // wrapper rotates its own local credentials around the core's ordinary
  // single attempt; the generic same-model retry and fallback chains stay in
  // this module and are never re-implemented by the wrapper.
  const dispatchRuntime = fastify.pluginRegistry.getManagedRuntimeFor(provider);
  if (dispatchRuntime?.dispatchRequest) {
    return dispatchRuntime.dispatchRequest({
      attempt: () => sendProviderAttempt(requestBody, config, provider, fastify, bypass, transformer, context),
      requestBody,
      config,
      provider,
      req: context?.req,
    });
  }
  return sendProviderAttempt(requestBody, config, provider, fastify, bypass, transformer, context);
}

/**
 * Only the SYSTEM text decides the identity-block heuristic (contract §1.6).
 * Scanning the whole body would let a user message containing the marker words
 * trip a 6h account cooldown on an ordinary quota 429.
 */
function geminiSystemText(requestBody: any): string {
  const parts = requestBody?.request?.systemInstruction?.parts ?? requestBody?.systemInstruction?.parts;
  if (!Array.isArray(parts)) return "";
  return parts.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("\n");
}

async function sendProviderAttempt(
  requestBody: any,
  config: any,
  provider: any,
  fastify: FastifyInstance,
  bypass: boolean,
  transformer: any,
  context: any
) {
  // Generic provider-plugin runtime (docs/design/provider-plugins.md): the
  // managed-subscription semantics (fixed upstream lock, cooling breaker, live
  // token injection, error taxonomy, 401-once-refresh) are contributed by the
  // provider's plugin — gemini-oauth included. The core only knows this seam.
  const pluginRuntime = fastify.pluginRegistry.getManagedRuntimeFor(provider);
  if (pluginRuntime) {
    // Circuit breaker before any network touch — including token refresh.
    await pluginRuntime.ensureUsable?.(config.__ccrManagedRequest ??= { model: requestBody?.model, provider, requestState: {} });
    await pluginRuntime.lockUpstream?.(config, provider);
  }
  const url = config.url || new URL(provider.baseUrl);

  // Apply timeout from config
  if (!config.TIMEOUT) {
    const timeoutMs = fastify.configService.get<string | number>('API_TIMEOUT_MS');
    if (timeoutMs) {
      config.TIMEOUT = typeof timeoutMs === 'string' ? parseInt(timeoutMs, 10) : timeoutMs;
    }
  }

  // Handle authentication in passthrough mode
  if (bypass && typeof transformer.auth === "function") {
    const auth = await transformer.auth(requestBody, provider, context);
    if (auth.body) {
      requestBody = auth.body;
      let headers = config.headers || {};
      if (auth.config?.headers) {
        headers = {
          ...headers,
          ...auth.config.headers,
        };
        delete headers.host;
        delete auth.config.headers;
      }
      config = {
        ...config,
        ...auth.config,
        headers,
      };
    } else {
      requestBody = auth;
    }
  }

  // Send HTTP request
  // Prepare headers
  let requestHeaders: Record<string, string> = {
    Authorization: `Bearer ${provider.apiKey}`,
    ...(config?.headers || {}),
  };

  if (pluginRuntime) {
    // Body is final here: body-derived headers (Codex session-id) work. The
    // per-attempt config lets dispatch wrappers re-sign with the credential
    // they selected for THIS attempt.
    requestHeaders = await pluginRuntime.signRequest({ headers: requestHeaders, requestBody, provider, config });
  }
  stampUpstreamSessionId(requestHeaders, context?.req);

  for (const key in requestHeaders) {
    if (requestHeaders[key] === "undefined") {
      delete requestHeaders[key];
    } else if (
      ["authorization", "Authorization"].includes(key) &&
      requestHeaders[key]?.includes("undefined")
    ) {
      delete requestHeaders[key];
    }
  }

  // Debug: log outgoing request to provider
  if (!pluginRuntime?.suppressDebugLog && isDebugLogEnabled(fastify.configService)) {
    logProviderRequest(fastify.log, context.req.id, {
      url: String(url),
      headers: requestHeaders,
      body: requestBody,
    });
  }

  const managedRequest = config.__ccrManagedRequest;
  const dispatchedModel = managedRequest?.model ?? requestBody.model;
  let response: Response;
  const dispatchUpstream = () => sendUnifiedRequest(
    url,
    requestBody,
    {
      ...config,
      headers: JSON.parse(JSON.stringify(requestHeaders)),
      httpsProxy: pluginRuntime ? undefined : resolveProviderProxyUrl(fastify.configService, provider),
    },
    context,
    pluginRuntime ? undefined : fastify.log
  );
  try {
    response = await dispatchUpstream();
    const chat: ChatCompletionCapture | undefined = context.req.chatCompletionCapture;
    if (chat) chat.unbookedAttempt = { provider: context.req.provider, model: context.req.body.model };
  } catch (sendError: any) {
    if (pluginRuntime) throw await pluginResponseError(pluginRuntime, 0, undefined, geminiSystemText(requestBody), describeTransportFailure(sendError), managedRequest);
    throw sendError;
  }

  // Provider-plugin 401 handling: one forced refresh + one re-dispatch —
  // nothing has been committed to the client yet. Only the forced-refresh
  // resend is allowed; a second 401 is terminal so the outer generic retry
  // cannot produce a third upstream call.
  if (!response.ok && pluginRuntime?.authRefresh && response.status === 401 && !pluginAttemptBudget(context.req, pluginRuntime, provider).refreshUsed) {
    // The one-refresh budget is per (runtime, provider): independent managed
    // subscriptions served by one runtime refresh independently. The shared
    // state survives primary/fallback request spreads.
    pluginAttemptBudget(context.req, pluginRuntime, provider).refreshUsed = true;
    try {
      await pluginRuntime.authRefresh.forceRefresh();
      requestHeaders = await pluginRuntime.signRequest({ headers: requestHeaders, requestBody, provider });
      response = await dispatchUpstream();
    } catch {
      // Refresh failed: fall through to classification of the original 401.
    }
    if (response.status === 401) (context.req as any).__retryAttempted = true;
  }

  // Handle request errors
  if (!response.ok) {
    let errorText: string;
    try { errorText = await response.text(); } catch (readError) {
      if (pluginRuntime) throw await pluginResponseError(pluginRuntime, response.status, undefined, geminiSystemText(requestBody), undefined, managedRequest);
      throw readError;
    }
    // Installed plugin runtimes classify first: the taxonomy belongs to the
    // plugin, the core only turns it into a thrown error. Classification and
    // redaction happen BEFORE any log or client-facing error is built — a raw
    // upstream envelope must never reach the log stream, and a subscription
    // token must never be recoverable from an error message.
    if (pluginRuntime) {
      const error = await pluginResponseError(pluginRuntime, response.status, errorText, geminiSystemText(requestBody), undefined, managedRequest);
      fastify.log.error(`[provider_response_error] Plugin(${pluginRuntime.name}) status=${response.status} code=${error.code}`);
      throw error;
    }
    fastify.log.error(
      `[provider_response_error] Error from provider(${provider.name},${dispatchedModel}: ${response.status}): ${errorText}`,
    );
    const errorDetail = context.req.chatCompletionCapture && (isEventStreamResponse(response) || looksLikeSSE(errorText))
      ? "Upstream SSE error" : errorText;
    const error = createApiError(
      `Error from provider(${provider.name},${dispatchedModel}: ${response.status}): ${errorDetail}`,
      response.status,
      "provider_response_error"
    );
    (error as any).isRateLimit = response.status === 429 || isRateLimitError(errorText);
    error.rawBody = errorText;
    throw error;
  }

  // Handle hidden errors in HTTP 200 OK responses (e.g. Zhipu rate limits, empty bodies)
  if (response.ok) {
    const contentType = response.headers.get("content-type") || "";
    const isStreamRequest = requestBody.stream === true;
    // DEBUG: log response metadata to diagnose why empty responses bypass checks
    fastify.log.info(
      `[hidden-error-check] provider=${provider.name} model=${dispatchedModel} stream=${requestBody.stream} isStreamRequest=${isStreamRequest} contentType=${contentType} ok=${response.ok} status=${response.status} hasBody=${!!response.body}`
    );
    // For non-streaming requests, always validate the response body regardless
    // of content-type. Some providers return 200 with empty body or non-JSON
    // content-type (e.g. text/event-stream for non-streaming requests), which
    // would bypass the JSON-only hidden error check and forward garbage to the client.
    if (!isStreamRequest || contentType.includes("application/json")) {
      let bodyText = "";
      try {
        const cloned = response.clone();
        bodyText = await cloned.text();
        if (!bodyText || bodyText.trim() === "") {
          throw new SyntaxError("Empty JSON body");
        }
        // An SSE stream mislabeled as application/json (Codex relay) is not a
        // hidden error — JSON.parse below would throw SyntaxError and kill a
        // perfectly good streaming response. Let it flow: formatResponse's
        // peek reclassifies it as a stream downstream.
        if (looksLikeSSE(bodyText)) {
          fastify.log.info(
            `[hidden-error-check] body is SSE mislabeled as ${contentType}, skipping JSON validation`
          );
          return response;
        }
        const bodyJson = JSON.parse(bodyText);
        // Plugin HTTP-200 envelope detection — the SECONDARY net (see
        // provider-plugins/types.ts): runtimes with a dispatch wrapper must
        // classify such envelopes INSIDE the wrapper (before the response is
        // returned) so rotation still happens; this only catches bodies a
        // wrapper already returned.
        if (pluginRuntime?.isErrorEnvelope?.(bodyJson)) {
          throw await pluginResponseError(pluginRuntime, response.status, bodyText, geminiSystemText(requestBody), undefined, managedRequest);
        }
        // Check if the response contains an error object
        if (bodyJson && typeof bodyJson === 'object' && bodyJson.error) {
          // If error is null or explicitly empty, it might not be a real error
          const hasRealError =
            typeof bodyJson.error === 'string' ||
            (typeof bodyJson.error === 'object' && Object.keys(bodyJson.error).length > 0);

          if (hasRealError) {
            // Installed plugin runtimes classify hidden HTTP-200 errors too:
            // same taxonomy, same noteUpstreamError bookkeeping, thrown through
            // the shared seam so fallback engages.
            if (pluginRuntime) {
              throw await pluginResponseError(pluginRuntime, response.status, bodyText, geminiSystemText(requestBody), undefined, managedRequest);
            }
            fastify.log.error(
              `[provider_response_error] Hidden error from provider(${provider.name},${dispatchedModel}: ${response.status}): ${bodyText}`,
            );
            // Classify as rate-limit when error text contains relevant keywords
            const isRateLimit = isRateLimitError(bodyText);
            const error = createApiError(
              `Error from provider(${provider.name},${dispatchedModel}: ${response.status}): ${bodyText}`,
              // Promote to 400 to trigger fallback and correct usage logging
              400,
              "provider_response_error"
            );
            (error as any).isRateLimit = isRateLimit;
            error.rawBody = bodyText;
            throw error;
          }
        }
      } catch (e: any) {
        if (pluginRuntime) {
          if (e?.pluginClassified === true) throw e;
          // Includes malformed/empty JSON, HTML interception and body read
          // errors. Nothing below may log or forward rawBody for a plugin.
          throw await pluginResponseError(pluginRuntime, response.status, undefined, geminiSystemText(requestBody), undefined, managedRequest);
        }
        // Empty or malformed JSON body on HTTP 200 — the provider returned an
        // invalid response. Throw to trigger fallback instead of forwarding
        // the empty response to the client, which would cause a different error.
        if (e instanceof SyntaxError) {
          fastify.log.warn(
            `[provider_response_error] Empty or malformed JSON response from provider(${provider.name},${dispatchedModel}: 200): "${bodyText}"`
          );
          const error = createApiError(
            `API returned an empty or malformed response (HTTP 200) from ${provider.name} — check for a proxy or gateway intercepting the request`,
            400,
            "provider_response_error"
          );
          error.rawBody = bodyText;
          throw error;
        }
        // For non-SyntaxError exceptions (e.g. network issues reading cloned body),
        // re-throw so they propagate and trigger fallback too.
        throw e;
      }
    }
  }

  // Debug: log non-stream response from provider
  if (!pluginRuntime?.suppressDebugLog && !requestBody.stream && isDebugLogEnabled(fastify.configService)) {
    const cloned = response.clone();
    const bodyText = await cloned.text();
    logProviderResponse(fastify.log, context.req.id, {
      status: response.status,
      headers: Object.fromEntries(Array.from(response.headers as any)),
      body: bodyText,
    });
  }

  return response;
}

/**
 * Process response transformer chain
 * Sequentially execute provider transformers, model-specific transformers, transformer's transformResponseIn
 */
async function processResponseTransformers(
  requestBody: any,
  response: any,
  provider: any,
  transformer: any,
  bypass: boolean,
  context: any
) {
  delete context.req.sourceInputUsage; // Each retry/fallback has its own source counters.
  let finalResponse = response;

  // Execute provider-level response transformers
  if (!bypass && provider.transformer?.use?.length) {
    for (const providerTransformer of Array.from(
      provider.transformer.use
    ).reverse() as Transformer[]) {
      if (
        !providerTransformer ||
        typeof providerTransformer.transformResponseOut !== "function"
      ) {
        continue;
      }
      finalResponse = await providerTransformer.transformResponseOut!(
        finalResponse,
        context
      );
    }
  }

  // Execute model-specific response transformers
  if (!bypass && provider.transformer?.[requestBody.model]?.use?.length) {
    for (const modelTransformer of Array.from(
      provider.transformer[requestBody.model].use
    ).reverse() as Transformer[]) {
      if (
        !modelTransformer ||
        typeof modelTransformer.transformResponseOut !== "function"
      ) {
        continue;
      }
      finalResponse = await modelTransformer.transformResponseOut!(
        finalResponse,
        context
      );
    }
  }

  // Execute transformer's transformResponseIn method
  if (!bypass && transformer.transformResponseIn) {
    // Expose provider to transformer so it can read cacheMode for usage translation
    if (!context.provider) context.provider = provider;
    finalResponse = await transformer.transformResponseIn(
      finalResponse,
      context
    );
  }

  // When a codex client sends requests to /v1/messages (instead of /v1/responses),
  // the response is in Anthropic SSE format which codex cannot parse. Apply the
  // Responses API conversion so codex can display the response correctly.
  if (context?.isCodexOnMessagesEndpoint) {
    try {
      const responsesTransformer = new OpenAIResponsesTransformer();
      finalResponse = await responsesTransformer.transformResponseIn(
        finalResponse,
        { ...context, provider }
      );
    } catch (e) {
      // If the conversion fails, fall through and return the original response
      console.error("Failed to apply Responses API conversion for codex client:", e);
    }
  }

  return finalResponse;
}

/**
 * Format and return response
 * Handle HTTP status codes, format streaming and regular responses
 */
async function formatResponse(response: any, reply: FastifyReply, _body: any, fastify?: FastifyInstance) {
  // Set HTTP status code
  if (!response.ok) {
    reply.code(response.status);
  }

  // Decide streaming from the upstream response's Content-Type, not the
  // request body: some providers answer a stream:true request with a JSON
  // error body, or answer a non-stream request with an SSE payload (e.g.
  // OpenRouter error responses starting with ": OPENROUTER PROCESSING").
  let isStream = isEventStreamResponse(response);

  // Bypass-mode providers skip the transformer chain entirely, so a body that
  // is actually SSE but mislabeled (Codex relay labels it application/json, and
  // some relays return a non-standard Content-Type like text/plain or an empty
  // one with an SSE body) reaches this point uncorrected and would fail JSON
  // parse below. Peek the first meaningful content for ANY non-stream
  // response: when it looks like SSE, stream it through instead. Restricting
  // the peek to application/json left non-standard Content-Types hitting the
  // JSON parse path and throwing "non-JSON response" on a healthy SSE body.
  // The peek accumulates across chunks because the first event may be split,
  // or preceded by an empty buffer / SSE heartbeat (": ping") before the real
  // "event:"/"data:" line — a single read would miss it and misclassify the
  // body as JSON.
  if (!isStream) {
    const peeked = await peekBodyForSSE(response);
    if (peeked) {
      if (peeked.isSSE) {
        isStream = true;
      }
      response = new Response(peeked.body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } else {
      // Body absent or already locked (e.g. consumed by an earlier reader),
      // so tee-based peek is impossible. Drain the full body as text and
      // reclassify: an SSE stream mislabeled as JSON still shows up here when
      // the body was null/locked when peekBodyForSSE ran. Wrap it as a stream
      // when it is SSE, otherwise leave it for JSON parsing below.
      const drained = await readBodyForSSE(response);
      response = drained.response;
      if (drained.isSSE) {
        isStream = true;
      }
    }
  }

  if (isStream) {
    reply.header("Content-Type", "text/event-stream");
    reply.header("Cache-Control", "no-cache");
    reply.header("Connection", "keep-alive");

    // Debug: tee stream to log SSE chunks
    if (fastify && !fastify.pluginRegistry.getManagedRuntimeFor(fastify.providerService.getProvider(reply.request.provider || "") as any)?.suppressDebugLog && isDebugLogEnabled(fastify.configService)) {
      const [debugStream, clientStream] = response.body.tee();
      const options = getDebugLogOptions(fastify.configService);
      readStreamForDebug(debugStream, fastify.log, reply.request.id, options);
      return reply.send(clientStream);
    }

    return reply.send(response.body);
  } else {
    // Handle regular JSON response. Parse leniently so a non-JSON upstream
    // body surfaces as a descriptive error instead of a raw SyntaxError.
    return parseResponseJson(response);
  }
}

export const registerApiRoutes = async (
  fastify: FastifyInstance
) => {
  // Health and info endpoints
  fastify.get("/", async () => {
    return { message: "LLMs API", version };
  });

  fastify.get("/health", async () => {
    return { status: "ok", timestamp: new Date().toISOString() };
  });

  // Provider health status endpoint
  fastify.get("/providers/health", async () => {
    const healthStore = getHealthStore();
    const states = healthStore.getAllStates();
    return {
      states: states.map(s => ({
        provider: s.provider,
        model: s.model,
        status: s.status,
        failureCount: s.failureCount,
        successCount: s.successCount,
        lastFailureTime: s.lastFailureTime,
        lastError: s.lastError,
        rateLimitUntil: s.rateLimitUntil ?? null,
      })),
      timestamp: new Date().toISOString(),
    };
  });

  const transformersWithEndpoint =
    fastify.transformerService.getTransformersWithEndpoint();

  for (const { transformer } of transformersWithEndpoint) {
    if (transformer.endPoint) {
      fastify.post(
        transformer.endPoint,
        async (req: FastifyRequest, reply: FastifyReply) => {
          return handleTransformerEndpoint(req, reply, fastify, transformer);
        }
      );
    }
  }

  fastify.post(
    "/providers",
    {
      schema: {
        body: {
          type: "object",
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            type: { type: "string", enum: ["openai", "anthropic"] },
            baseUrl: { type: "string" },
            apiKey: { type: "string" },
            models: { type: "array", items: { type: "string" } },
            proxyEnabled: { type: "boolean" },
          },
          required: ["id", "name", "type", "baseUrl", "apiKey", "models"],
        },
      },
    },
    async (
      request: FastifyRequest<{ Body: RegisterProviderRequest }>,
      _reply: FastifyReply
    ) => {
      // Validation
      const { name, baseUrl, apiKey, models } = request.body;

      if (!name?.trim()) {
        throw createApiError(
          "Provider name is required",
          400,
          "invalid_request"
        );
      }

      if (!baseUrl || !isValidUrl(baseUrl)) {
        throw createApiError(
          "Valid base URL is required",
          400,
          "invalid_request"
        );
      }

      if (!apiKey?.trim()) {
        throw createApiError("API key is required", 400, "invalid_request");
      }

      if (!models || !Array.isArray(models) || models.length === 0) {
        throw createApiError(
          "At least one model is required",
          400,
          "invalid_request"
        );
      }

      // Check if provider already exists
      if (fastify.providerService.getProvider(request.body.name)) {
        throw createApiError(
          `Provider with name '${request.body.name}' already exists`,
          400,
          "provider_exists"
        );
      }

      return fastify.providerService.registerProvider(request.body);
    }
  );

  fastify.get("/providers", async () => {
    return fastify.providerService.getProviders();
  });

  fastify.get(
    "/providers/:id",
    {
      schema: {
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
    },
    async (request: FastifyRequest<{ Params: { id: string } }>) => {
      const provider = fastify.providerService.getProvider(
        request.params.id
      );
      if (!provider) {
        throw createApiError("Provider not found", 404, "provider_not_found");
      }
      return provider;
    }
  );

  fastify.put(
    "/providers/:id",
    {
      schema: {
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        body: {
          type: "object",
          properties: {
            name: { type: "string" },
            type: { type: "string", enum: ["openai", "anthropic"] },
            baseUrl: { type: "string" },
            apiKey: { type: "string" },
            models: { type: "array", items: { type: "string" } },
            proxyEnabled: { type: "boolean" },
            enabled: { type: "boolean" },
          },
        },
      },
    },
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Body: Partial<LLMProvider>;
      }>,
      _reply
    ) => {
      const provider = fastify.providerService.updateProvider(
        request.params.id,
        request.body
      );
      if (!provider) {
        throw createApiError("Provider not found", 404, "provider_not_found");
      }
      return provider;
    }
  );

  fastify.delete(
    "/providers/:id",
    {
      schema: {
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
    },
    async (request: FastifyRequest<{ Params: { id: string } }>) => {
      const success = fastify.providerService.deleteProvider(
        request.params.id
      );
      if (!success) {
        throw createApiError("Provider not found", 404, "provider_not_found");
      }
      return { message: "Provider deleted successfully" };
    }
  );

  fastify.patch(
    "/providers/:id/toggle",
    {
      schema: {
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        body: {
          type: "object",
          properties: { enabled: { type: "boolean" } },
          required: ["enabled"],
        },
      },
    },
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Body: { enabled: boolean };
      }>,
      _reply
    ) => {
      const success = fastify.providerService.toggleProvider(
        request.params.id,
        request.body.enabled
      );
      if (!success) {
        throw createApiError("Provider not found", 404, "provider_not_found");
      }
      return {
        message: `Provider ${
          request.body.enabled ? "enabled" : "disabled"
        } successfully`,
      };
    }
  );
};

/**
 * Check if an error message or response body indicates a rate-limit error.
 * Matches common patterns across providers (OpenAI, GLM/Zhipu, Anthropic, etc.).
 */
function isRateLimitError(text: string, allowAmbiguous = true): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes('rate limit') ||
    lower.includes('rate_limit') ||
    lower.includes('rate_limit_error') ||
    lower.includes('too many requests') ||
    (allowAmbiguous && lower.includes('too many')) ||
    lower.includes('quota exhausted') ||
    lower.includes('qps_limit') ||
    lower.includes('token_limit') ||
    lower.includes('限流') ||
    lower.includes('频率限制')
  );
}

// For Chat, surface a rejected request without sending it to more providers.
// Preserve the provider's rate-limit classification even when it uses a 4xx
// other than 429. A request timeout can also recover on the next attempt.
// 402 Payment Required is the provider account's billing state (e.g. an
// exhausted balance), not a rejected request: the payload is valid and another
// provider can serve it, so it keeps the generic retry/fallback path and the
// health-store isolation instead of locking every request onto the unpaid
// model.
// 401 Unauthorized is likewise a credential state of this specific provider
// (revoked/expired key), not a malformed request: another provider's
// credentials can serve the same payload. Treating it as terminal locked
// clients that use /v1/chat/completions onto a dead key forever (the request
// itself is valid, so every retry hit the same 401 with no fallback and no
// health isolation). Managed-plugin auth failures stay recoverable already via
// the plugin-classified guard above. 400/403 request-rejection semantics are
// unchanged.
function isTerminalChatError(error: any): boolean {
  // Managed plugins classify failures within their own account budget. Keep
  // their cross-provider recovery behavior (including exhausted accounts).
  if (isPluginClassifiedError(error)) return false;
  const status = error?.statusCode;
  const rateLimited = error?.isRateLimit && (typeof error.rawBody !== "string" || isRateLimitError(error.rawBody, false));
  return status >= 400 && status < 500 && status !== 401 && status !== 402 && status !== 408 && status !== 429 && !rateLimited;
}

const AGY_PLUGIN = "gemini-agy-acp";

function isAgyRoute(provider: LLMProvider, model: string, registry: PluginRegistry): boolean {
  const usesAgy = (transformers?: Transformer[]) => transformers?.some(t => t.name === AGY_PLUGIN);
  return registry.getManagedRuntimeFor(provider)?.name === AGY_PLUGIN ||
    !!usesAgy(provider.transformer?.use) || !!usesAgy(provider.transformer?.[model]?.use);
}

function chatUsesTools(body: any): boolean {
  const named = (name: unknown) => typeof name === "string" && name.trim().length > 0;
  const namedTool = (tool: any) =>
    (tool?.type === "function" || tool?.type === "custom") && named(tool[tool.type]?.name);
  const tools = body.tools;
  if (tools !== undefined && !(Array.isArray(tools) && tools.every(namedTool))) return false;

  const functions = body.functions;
  if (functions !== undefined && !(Array.isArray(functions) && functions.every(fn => named(fn?.name)))) return false;
  const legacyChoice = body.function_call;
  if (legacyChoice != null && !["auto", "none"].includes(legacyChoice) && !named(legacyChoice.name)) return false;

  const choice = body.tool_choice;
  if (choice != null) {
    if (["auto", "none", "required"].includes(choice) || namedTool(choice)) return true;
    const allowed = choice.allowed_tools;
    return choice.type === "allowed_tools" && ["auto", "required"].includes(allowed?.mode) &&
      Array.isArray(allowed.tools) && allowed.tools.length > 0 && allowed.tools.every(namedTool);
  }
  if (tools?.length || functions?.length || legacyChoice != null) return true;

  return Array.isArray(body.messages) && body.messages.some((message: any) => {
    if (message?.role === "tool") return named(message.tool_call_id) && message.content != null;
    if (message?.role === "function") return named(message.name) && message.content != null;
    if (message?.role !== "assistant") return false;
    if (named(message.function_call?.name) && typeof message.function_call.arguments === "string") return true;
    return Array.isArray(message.tool_calls) && message.tool_calls.length > 0 && message.tool_calls.every((call: any) =>
      namedTool(call) && named(call.id) &&
      (call.type === "function" ? typeof call.function.arguments === "string" : typeof call.custom.input === "string"));
  });
}

/**
 * Detect tool use in an Anthropic /v1/messages body. Only well-formed signals
 * count (named tools, a usable tool_choice, or tool_use/tool_result history),
 * so a purely malformed payload keeps its existing non-skipped behavior. Each
 * signal is evaluated independently rather than short-circuiting on a malformed
 * tools array like chatUsesTools does; this also detects a tool signal alongside a
 * malformed array. Anthropic clients send tools as {name, input_schema}.
 */
function anthropicUsesTools(body: any): boolean {
  const named = (name: unknown) => typeof name === "string" && name.trim().length > 0;
  const tools = body?.tools;
  if (Array.isArray(tools) && tools.length > 0 && tools.every((tool: any) => named(tool?.name))) return true;
  const choice = body?.tool_choice;
  if (choice?.type === "auto" || choice?.type === "any") return true;
  if (choice?.type === "tool" && named(choice.name)) return true;
  return Array.isArray(body?.messages) && body.messages.some((message: any) =>
    Array.isArray(message?.content) && message.content.some((block: any) =>
      (block?.type === "tool_use" && named(block.name) && named(block.id)) ||
      (block?.type === "tool_result" && named(block.tool_use_id))));
}

function isLoopbackPreset(provider: LLMProvider): boolean {
  return provider.name === CCR_SELF_PROVIDER_NAME && provider.pluginManaged === true;
}

// Helper function
function isValidUrl(url: string): boolean {
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}
