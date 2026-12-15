/**
 * Codex request-body finalizer — the outbound quirk layer that turns a
 * Responses request produced by the `openai-responses` transformer into the
 * exact body the ChatGPT Codex backend accepts.
 *
 * Protocol source (first-hand): yetone/magpie
 *   - internal/provider/codex_request.go  codexBody / codexInput /
 *     conversationKey / sessionHeaders
 *   - internal/gateway/codex_tier.go  subscription tier selection and fast alias
 *   - docs/design/provider-plugins.md §5.2 (approved product spec)
 *   - research: codex-dataplane.md §2 (research artefacts, quoted verbatim)
 *
 * PURE: no I/O, no clock, no randomness (an explicit `now` injection is used
 * for the synthesised session key so the same conversation hashes the same),
 * no mutation of the caller's body — always a structured clone. This is why it
 * lives in its own module: the transformer and the tests can call it without a
 * service, a network or a host.
 *
 * The finalize contract, in the order magpie applies it:
 *  1. drop sampling knobs, stored-response references and explicit cache
 *     options the backend rejects;
 *  2. force stateless streaming: store:false, stream:true;
 *  3. tool_choice:"auto", parallel_tool_calls default true, text.verbosity;
 *  4. reasoning: effort "ultra" → "max"; summary "auto";
 *     include "reasoning.encrypted_content" (cross-turn reasoning carry-back);
 *  5. input items: no `id`, system role → developer, item_reference dropped,
 *     call_id > 64 → sha256 hex, orphan function_call_output rewritten as an
 *     assistant text message;
 *  6. instructions: no synced template → the client's field is left exactly as
 *     it arrived. With a template there are two layouts, chosen per model by
 *     codexInstructionsAfterInput(): legacy keeps the template in the
 *     top-level field and prepends the client's prompt as a developer message;
 *     leading (GPT-6.2+) puts the template in the FIRST developer message,
 *     keeps the client's prompt verbatim as the next one and removes the
 *     top-level field, because that backend reads the field after `input`
 *     and bills it uncached on every request;
 *  7. prompt_cache_key: kept when the client supplied one, otherwise derived
 *     from the conversation prefix.
 *
 * NOT in scope (approved MVP exclusions): web_search declaration injection,
 * additional_tools ("Responses Lite"), zstd compression.
 */

import { createHash } from "node:crypto";
import type { CodexServiceTier } from "./service-tier";

export const CODEX_PARALLEL_TOOL_CALLS_DEFAULT = true;
export const CODEX_TEXT_VERBOSITY_DEFAULT = "medium";
export const CODEX_REASONING_SUMMARY_DEFAULT = "auto";
export const CODEX_ENCRYPTED_REASONING_INCLUDE = "reasoning.encrypted_content";
/** call_id ceiling the backend accepts (magpie BoundCallID). */
export const CODEX_MAX_CALL_ID = 64;
/** orphan function_call_output truncation (magpie orphanOutput). */
export const CODEX_MAX_ORPHAN_OUTPUT = 16000;

/** Fields the backend rejects outright; dropped unconditionally. */
const DROP_FIELDS = [
  "max_output_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "previous_response_id",
  "user",
  "safety_identifier",
  "prompt_cache_options",
] as const;

/** service_tier survives only for Codex's own two tiers. */
const ALLOWED_SERVICE_TIERS = new Set(["priority", "ultrafast"]);

export interface CodexFinalizeOptions {
  /** Only the managed subscription route opts into tier selection. */
  serviceTier?: CodexServiceTier;
  /**
   * Codex's own instructions for THIS model (from the /models response's
   * base_instructions / instructions_template, cached by the auth service).
   * Absent: the client's own instructions stay in place.
   */
  modelInstructions?: string;
  /**
   * The requested model slug, used only to decide the instructions layout.
   * It must be the SAME value that looked up `modelInstructions` so the gate
   * and the template can never disagree about which model is in flight.
   */
  model?: string;
  /**
   * Stable per-conversation identity (thread/session id). When the body has
   * no prompt_cache_key, this is the whole hash seed: with it present, the
   * key cannot collide across sessions regardless of content. Without it,
   * the key degrades to the content anchor (applied Codex instructions +
   * first user turn) below.
   */
  sessionId?: string;
}

function clone<T>(value: T): T {
  // structuredClone handles Uint8Array/Buffer and cyclic-free plain data; a
  // JSON round-trip would corrupt binary image payloads. Fall back to JSON for
  // exotic values older runtimes cannot clone.
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value)) as T;
  }
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** magpie BoundCallID: a foreign provider may join ids past the backend limit. */
function boundCallId(callId: unknown): unknown {
  if (typeof callId !== "string" || callId.length <= CODEX_MAX_CALL_ID) return callId;
  return sha256Hex(callId);
}

/** Host-side module only (never the browser card chunk); node:crypto is fine. */
function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * magpie conversationKey shape: 8-4-4-4-12 hex groups from a sha256.
 *
 * The anchor is the APPLIED Codex instructions (only when the model sync
 * installed them; never an unsynced client instructions) + the first USER
 * turn. Everything before that user turn is deliberately skipped:
 * Claude-Code-style clients put their own system prompt (a developer
 * message) in front and regenerate it on every turn — date, environment
 * summary, todo state. Hashing that preamble made the derived key change
 * every turn, so the backend treated each request as a brand-new
 * conversation and only the fixed Codex instructions survived in cache
 * (2026-11-02 incident: 10% cache hit on sessionless pi requests vs 94.7%
 * on session-keyed ones; a repro with a dynamic first block hit 0%). With a
 * real session id it is the whole seed — distinct sessions never share a
 * key regardless of content.
 *
 * Two deliberate exclusions, both cache-routing-only (the stateless backend
 * always generates from the request body, and its prefix match is
 * token-exact, so a shared key can only share a routing bucket, never an
 * answer):
 *  - tools, stable developer items, and everything before the first user
 *    turn are not hashed, so conversations differing only there share a
 *    key;
 *  - with no user turn, no session id and no synced instructions the key
 *    collapses to one shared constant. That is pathological for a stateless
 *    chat request and stays deterministic rather than randomised, since a
 *    per-turn random id would defeat cross-turn caching entirely.
 */
function conversationKey(instructions: string, input: any[], sessionId: string): string {
  const parts: string[] = [];
  if (instructions) parts.push(instructions);
  for (const item of input) {
    if (item?.role === "user") {
      parts.push(JSON.stringify(item));
      break;
    }
  }
  const digest = sha256Hex(sessionId + "\u0000" + parts.join("\u0000"));
  return [
    digest.slice(0, 8), digest.slice(8, 12), digest.slice(12, 16),
    digest.slice(16, 20), digest.slice(20, 32),
  ].join("-");
}

/** Input items may arrive as a bare string; the backend wants a user message. */
function normalizeInputShape(input: unknown): any[] {
  if (typeof input === "string") {
    return [{ type: "message", role: "user", content: [{ type: "input_text", text: input }] }];
  }
  return Array.isArray(input) ? input : [];
}

/** Rewrite one input item to the stateless shape Codex sends. */
function normalizeItem(item: any, boundCallIds: Map<unknown, unknown>): any | null {
  if (!isPlainObject(item)) return null;
  // item_reference points at a stored item; `store:false` keeps nothing.
  if (item.type === "item_reference") return null;
  const next: any = { ...item };
  // No id ever rides on an item of a stateless request.
  delete next.id;
  // The backend rejects unknown top-level item fields with 400
  // "Unknown parameter: input[N].thinking" (observed live): the unified
  // assistant shape carries a top-level `thinking` field extracted by
  // anthropic.transformer for OpenAI-compatible reasoning upstreams. Defense
  // in depth — the openai-responses transformer strips it upstream of here.
  delete next.thinking;
  // The backend rejects role:"system"; developer carries the same meaning.
  if (next.role === "system") next.role = "developer";
  if (next.call_id !== undefined) {
    const bounded = boundCallId(next.call_id);
    if (bounded !== next.call_id) {
      boundCallIds.set(item.call_id, bounded);
      next.call_id = bounded;
    }
  }
  return next;
}

function textOfOutput(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    return output
      .map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  if (isPlainObject(output) && typeof output.text === "string") return output.text;
  try { return JSON.stringify(output ?? ""); } catch { return String(output); }
}

/**
 * A function_call_output with no matching function_call in the same input is
 * rejected by the backend (a stateless request must carry the call). Rewrite
 * it as an assistant text message so the model still sees the tool result
 * (magpie orphanOutput, truncated to CODEX_MAX_ORPHAN_OUTPUT).
 */
function orphanOutputAsMessage(item: any): any {
  let text = textOfOutput(item.output);
  if (text.length > CODEX_MAX_ORPHAN_OUTPUT) text = text.slice(0, CODEX_MAX_ORPHAN_OUTPUT);
  return {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: `[tool output for ${String(item.call_id ?? "unknown")}]\n${text}` }],
  };
}

function finalizeInput(input: unknown): { input: any[]; callIds: Map<unknown, unknown> } {
  const raw = normalizeInputShape(clone(input));
  const boundCallIds = new Map<unknown, unknown>();
  const normalized = raw.map((item) => normalizeItem(item, boundCallIds)).filter((item) => item !== null);
  // Collect the calls that survive normalization — after call_id bounding.
  const calls = new Set<unknown>();
  for (const item of normalized) {
    if (item.type === "function_call") calls.add(item.call_id);
  }
  const out: any[] = [];
  for (const item of normalized) {
    if (item.type === "function_call_output" && !calls.has(item.call_id)) {
      out.push(orphanOutputAsMessage(item));
      continue;
    }
    out.push(item);
  }
  return { input: out, callIds: boundCallIds };
}

/** reasoning block: effort alias, summary default, encrypted-content include. */
function finalizeReasoning(body: Record<string, any>): void {
  const reasoning = isPlainObject(body.reasoning) ? body.reasoning : undefined;
  const effort = typeof reasoning?.effort === "string" ? reasoning.effort.trim().toLowerCase() : "";
  if (effort === "none") {
    // No reasoning at all: the encrypted-content include is meaningless, but a
    // client's OTHER include entries survive — drop only our own.
    if (Array.isArray(body.include)) {
      const kept = body.include.filter((v: unknown) => v !== CODEX_ENCRYPTED_REASONING_INCLUDE);
      if (kept.length) body.include = kept;
      else delete body.include;
    }
    if (reasoning) body.reasoning = reasoning;
    return;
  }
  if (reasoning && effort === "ultra") reasoning.effort = "max";
  if (reasoning && reasoning.summary === undefined) reasoning.summary = CODEX_REASONING_SUMMARY_DEFAULT;
  const include = Array.isArray(body.include) ? body.include.filter((v: unknown) => typeof v === "string") : [];
  if (!include.includes(CODEX_ENCRYPTED_REASONING_INCLUDE)) include.push(CODEX_ENCRYPTED_REASONING_INCLUDE);
  body.include = include;
}

function firstLine(text: string): string {
  return (text.split(/\r?\n/, 1)[0] ?? "").trim();
}

/**
 * On GPT-6.2 and newer 6.x models the API places top-level instructions
 * after the cacheable prefix. Move reusable text to the initial developer
 * block. Match exact, unpadded slugs as in the model lookup. Other major
 * versions and unrecognised formats retain the legacy layout.
 */
export function codexInstructionsAfterInput(model: string | undefined): boolean {
  if (typeof model !== "string") return false;
  // The minor is written without a leading zero (`6.02` is a malformed slug,
  // not a second way to spell 6.2); `(?:0|[1-9]\d*)` enforces that while
  // the numeric compare below decides the threshold.
  const match = /^gpt-6\.(0|[1-9]\d*)(?:-[a-z0-9]+)*$/.exec(model);
  if (!match) return false;
  const minor = Number(match[1]);
  return Number.isInteger(minor) && minor >= 2;
}

type InstructionsLayout = {
  input: any[];
  /** The Codex template that actually reached the request body, if any. */
  appliedInstructions: string;
};

/**
 * Legacy layout (every model outside codexInstructionsAfterInput): the Codex
 * instructions REPLACE the client's top-level field and the client's own
 * instructions are prepended as a developer message unless their first line
 * says they already are the Codex instructions. magpie codexBody, verbatim.
 */
function finalizeInstructionsLegacy(body: Record<string, any>, input: any[], modelInstructions: string): InstructionsLayout {
  const own = typeof body.instructions === "string" ? body.instructions : "";
  let nextInput = input;
  if (own.trim() !== "" && firstLine(own) !== firstLine(modelInstructions)) {
    nextInput = [{
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: own }],
    }, ...input];
  }
  body.instructions = modelInstructions;
  return { input: nextInput, appliedInstructions: modelInstructions };
}

/**
 * Cache-eligible layout (codexInstructionsAfterInput): the template becomes
 * the first developer message and the top-level field is removed. The
 * client's own instructions are kept VERBATIM as the next developer message
 * whenever they are non-blank and not the full template, compared on the
 * whole text — a first-line match with a different body must survive, since
 * dropping it would silently change what the model is told.
 */
function finalizeInstructionsLeading(body: Record<string, any>, input: any[], modelInstructions: string): InstructionsLayout {
  const developer = (text: string) => ({
    type: "message", role: "developer", content: [{ type: "input_text", text }],
  });
  const leading = [developer(modelInstructions)];
  // normalizeResponsesBody moves a Responses caller's instructions to system.
  // Messages clients instead reach this point with instructions. Only merge
  // exact duplicates within this prefix, leaving conversation history alone.
  const seen = new Set([modelInstructions]);
  for (const text of [body.instructions, body.system]) {
    if (typeof text === "string" && text.trim() && !seen.has(text)) {
      leading.push(developer(text));
      seen.add(text);
    }
  }
  if (typeof body.system === "string") delete body.system;
  delete body.instructions;
  return { input: [...leading, ...input], appliedInstructions: modelInstructions };
}

/**
 * No usable template (offline / not synced): keep the client's field exactly
 * as it arrived — present, empty or absent — and inject nothing. The client's
 * prompt is NOT a stable anchor for the cache key.
 */
function finalizeInstructions(body: Record<string, any>, input: any[], modelInstructions: string | undefined, model: string | undefined): InstructionsLayout {
  if (typeof modelInstructions !== "string" || modelInstructions.trim() === "") {
    return { input, appliedInstructions: "" };
  }
  return codexInstructionsAfterInput(model)
    ? finalizeInstructionsLeading(body, input, modelInstructions)
    : finalizeInstructionsLegacy(body, input, modelInstructions);
}

/**
 * Finalize a Responses body into the Codex wire body. Pure: the argument is
 * never mutated and the caller's shared object cannot be poisoned.
 */
export function codexFinalizeBody(body: any, options: CodexFinalizeOptions = {}): any {
  const source = isPlainObject(body) ? clone(body) : {};
  const out: Record<string, any> = { ...source };

  for (const key of DROP_FIELDS) delete out[key];
  if (options.serviceTier === "standard") {
    delete out.service_tier;
  } else if (options.serviceTier === "priority" || (options.serviceTier === "follow" && out.service_tier === "fast")) {
    out.service_tier = "priority";
  } else if (typeof out.service_tier === "string" && !ALLOWED_SERVICE_TIERS.has(out.service_tier)) {
    delete out.service_tier;
  }

  // Stateless streaming is mandatory.
  out.store = false;
  out.stream = true;
  out.tool_choice = "auto";
  if (out.parallel_tool_calls === undefined) out.parallel_tool_calls = CODEX_PARALLEL_TOOL_CALLS_DEFAULT;
  if (!isPlainObject(out.text)) out.text = { verbosity: CODEX_TEXT_VERBOSITY_DEFAULT };

  finalizeReasoning(out);

  // The applied template anchors both layouts. The top-level field can be
  // absent after relocation or contain a volatile client prompt before sync.
  const { input, appliedInstructions: stableInstructions } = finalizeInstructions(
    out, finalizeInput(out.input).input, options.modelInstructions, options.model,
  );
  out.input = input;

  if (typeof out.prompt_cache_key !== "string" || out.prompt_cache_key.trim() === "") {
    // With a real session id it is the whole seed. Without one, the seed stays
    // empty: conversationKey() already anchors on the stable instructions +
    // the first user turn, which are stable across a conversation. The old
    // seed folded in input[0] (the client's volatile developer/system
    // preamble), which reset the derived key — and the upstream cache — on
    // every turn.
    const seed = typeof options.sessionId === "string" && options.sessionId
      ? options.sessionId
      : "";
    out.prompt_cache_key = conversationKey(
      stableInstructions,
      input,
      seed,
    );
  }

  return out;
}

/**
 * The session header value for a finalized body: its prompt_cache_key. The
 * backend finds a conversation's cached prompt by the session-id/thread-id
 * HEADERS, not by the body key alone (magpie #1473: 0 cached tokens without
 * them). Exposed so the runtime and the transformer derive it identically.
 */
export function codexSessionKey(body: any): string | undefined {
  const key = body?.prompt_cache_key;
  return typeof key === "string" && key ? key : undefined;
}
