/**
 * codexFinalizeBody — the outbound quirk layer (docs/design/provider-plugins.md
 * §5.2; research codex-dataplane.md §2). Every assertion pins a field the
 * ChatGPT Codex backend REQUIRES or REJECTS, so a silent regression here is a
 * 400 in production, not a cosmetic difference.
 *
 * Pure function only: no network, no service, no host.
 */
import { describe, expect, it } from "vitest";
import {
  CODEX_ENCRYPTED_REASONING_INCLUDE,
  CODEX_MAX_CALL_ID,
  CODEX_MAX_ORPHAN_OUTPUT,
  codexFinalizeBody,
  codexInstructionsAfterInput,
  codexSessionKey,
} from "../src/finalize-body";

const base = (over: Record<string, any> = {}) => ({
  model: "gpt-5.1-codex",
  input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
  ...over,
});

describe("codexFinalizeBody — stateless streaming shape", () => {
  it("forces store:false and stream:true", () => {
    const out = codexFinalizeBody(base({ store: true, stream: false }));
    expect(out.store).toBe(false);
    expect(out.stream).toBe(true);
  });

  it("drops every sampling/storage field the backend rejects", () => {
    const out = codexFinalizeBody(base({
      max_output_tokens: 100, max_completion_tokens: 100, temperature: 0.3, top_p: 0.9,
      previous_response_id: "resp_1", user: "u", safety_identifier: "s",
      prompt_cache_options: { mode: "explicit" },
    }));
    for (const key of ["max_output_tokens", "max_completion_tokens", "temperature", "top_p",
      "previous_response_id", "user", "safety_identifier", "prompt_cache_options"]) {
      expect(out).not.toHaveProperty(key);
    }
  });

  it("keeps only Codex's own service tiers", () => {
    expect(codexFinalizeBody(base({ service_tier: "priority" })).service_tier).toBe("priority");
    expect(codexFinalizeBody(base({ service_tier: "ultrafast" })).service_tier).toBe("ultrafast");
    expect(codexFinalizeBody(base({ service_tier: "flex" }))).not.toHaveProperty("service_tier");
  });

  it("sets tool_choice auto and defaults parallel_tool_calls to true without overriding an explicit value", () => {
    expect(codexFinalizeBody(base({ tool_choice: "required" })).tool_choice).toBe("auto");
    expect(codexFinalizeBody(base()).parallel_tool_calls).toBe(true);
    expect(codexFinalizeBody(base({ parallel_tool_calls: false })).parallel_tool_calls).toBe(false);
  });

  it("defaults text.verbosity but preserves an explicit text block", () => {
    expect(codexFinalizeBody(base()).text).toEqual({ verbosity: "medium" });
    expect(codexFinalizeBody(base({ text: { verbosity: "low" } })).text).toEqual({ verbosity: "low" });
  });
});

describe("codexFinalizeBody — reasoning", () => {
  it("adds the encrypted-content include and the summary default", () => {
    const out = codexFinalizeBody(base({ reasoning: { effort: "high" } }));
    expect(out.reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(out.include).toEqual([CODEX_ENCRYPTED_REASONING_INCLUDE]);
  });

  it("does not duplicate an existing include entry", () => {
    const out = codexFinalizeBody(base({ reasoning: { effort: "high" }, include: [CODEX_ENCRYPTED_REASONING_INCLUDE] }));
    expect(out.include).toEqual([CODEX_ENCRYPTED_REASONING_INCLUDE]);
  });

  it("maps the Codex 'ultra' alias to max", () => {
    expect(codexFinalizeBody(base({ reasoning: { effort: "ultra" } })).reasoning.effort).toBe("max");
  });

  it("drops only the encrypted-content include when effort is none, keeping client includes", () => {
    const out = codexFinalizeBody(base({
      reasoning: { effort: "none" },
      include: [CODEX_ENCRYPTED_REASONING_INCLUDE, "file_search_call.results"],
    }));
    expect(out.include).toEqual(["file_search_call.results"]);
  });
});

describe("codexFinalizeBody — input items", () => {
  it("wraps a bare string input as a user message", () => {
    const out = codexFinalizeBody({ model: "m", input: "hello" });
    expect(out.input).toEqual([{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }]);
  });

  it("rewrites system role to developer (backend rejects system)", () => {
    const out = codexFinalizeBody(base({
      input: [{ type: "message", role: "system", content: [{ type: "input_text", text: "rules" }] }],
    }));
    expect(out.input[0].role).toBe("developer");
  });

  it("strips every item id and drops item_reference", () => {
    const out = codexFinalizeBody(base({
      input: [
        { type: "message", role: "user", id: "msg_1", content: [{ type: "input_text", text: "a" }] },
        { type: "item_reference", id: "ref_1" },
        { type: "function_call", id: "fc_1", call_id: "call_1", name: "t", arguments: "{}" },
      ],
    }));
    expect(out.input).toHaveLength(2);
    expect(out.input.some((i: any) => i.type === "item_reference")).toBe(false);
    for (const item of out.input) expect(item).not.toHaveProperty("id");
  });

  it("bounds call_ids longer than 64 characters with a stable sha256", () => {
    const long = "x".repeat(80);
    const a = codexFinalizeBody(base({
      input: [{ type: "function_call", call_id: long, name: "t", arguments: "{}" },
        { type: "function_call_output", call_id: long, output: "ok" }],
    }));
    const b = codexFinalizeBody(base({
      input: [{ type: "function_call", call_id: long, name: "t", arguments: "{}" },
        { type: "function_call_output", call_id: long, output: "ok" }],
    }));
    expect(a.input[0].call_id).toHaveLength(CODEX_MAX_CALL_ID);
    expect(a.input[0].call_id).toBe(b.input[0].call_id); // deterministic
    // The output keeps the SAME bounded id, so the pair stays matched.
    expect(a.input[1].type).toBe("function_call_output");
    expect(a.input[1].call_id).toBe(a.input[0].call_id);
  });

  it("rewrites an orphan function_call_output as an assistant message, truncated", () => {
    const out = codexFinalizeBody(base({
      input: [{ type: "function_call_output", call_id: "missing", output: "y".repeat(20000) }],
    }));
    expect(out.input).toHaveLength(1);
    expect(out.input[0].role).toBe("assistant");
    expect(out.input[0].type).toBe("message");
    const text = out.input[0].content[0].text as string;
    expect(text.length).toBeLessThanOrEqual(CODEX_MAX_ORPHAN_OUTPUT + 64);
  });

  it("keeps a matched function_call_output intact", () => {
    const out = codexFinalizeBody(base({
      input: [
        { type: "function_call", call_id: "c1", name: "t", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "result" },
      ],
    }));
    expect(out.input[1]).toMatchObject({ type: "function_call_output", call_id: "c1", output: "result" });
  });
});

describe("codexFinalizeBody — instructions", () => {
  const CODEX = "You are Codex, based on GPT-5.\nSecond line.";

  it("replaces the client's instructions with Codex's and prepends the client's as a developer message", () => {
    const out = codexFinalizeBody(base({ instructions: "client rules\nmore" }), { modelInstructions: CODEX });
    expect(out.instructions).toBe(CODEX);
    expect(out.input[0]).toMatchObject({ type: "message", role: "developer" });
    expect(out.input[0].content[0].text).toBe("client rules\nmore");
    expect(out.input[1].role).toBe("user");
  });

  it("does NOT prepend when the client instructions already ARE the Codex instructions (first line match)", () => {
    const out = codexFinalizeBody(base({ instructions: "You are Codex, based on GPT-5.\nDIFFERENT tail" }), { modelInstructions: CODEX });
    expect(out.instructions).toBe(CODEX);
    expect(out.input).toHaveLength(1);
    expect(out.input[0].role).toBe("user");
  });

  it("leaves the client's instructions alone when no Codex instructions are cached", () => {
    const out = codexFinalizeBody(base({ instructions: "client rules" }));
    expect(out.instructions).toBe("client rules");
    expect(out.input).toHaveLength(1);
  });
});

describe("codexInstructionsAfterInput — layout gate", () => {
  // Only an explicit gpt-6.<minor> with minor >= 2 takes the leading layout.
  // Every doubt resolves to the legacy layout: moving the template for a model
  // that still reads it first can only cost cache.
  it.each([
    "gpt-6.2", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra", "gpt-6.10-sol", "gpt-6.9",
  ])("takes the leading layout for %s", (slug) => {
    expect(codexInstructionsAfterInput(slug)).toBe(true);
  });

  it.each([
    "gpt-6", "gpt-6-luna", "gpt-6.1-sol", "gpt-6.0-sol", "gpt-5.1-codex", "gpt-7", "gpt-7.1-sol",
    // Surrounding whitespace is NOT tolerated: the synced template map is an
    // exact lookup, so a padded slug could never resolve a template anyway.
    " gpt-6.3-astra ", "gpt-6.02", "gpt-6.002-astra",
    "o3", "codex/gpt-6.2-sol", "openai/gpt-6.3-astra", "gpt-6.x-sol", "gpt-6.2-Sol",
    "GPT-6.2-sol", "gpt-06.2-sol", "gpt-6.2.1-sol", "gpt-6.2-", "", "   ",
  ])("keeps the legacy layout for %j", (slug) => {
    expect(codexInstructionsAfterInput(slug)).toBe(false);
  });

  it("keeps the legacy layout when the model is missing", () => {
    expect(codexInstructionsAfterInput(undefined)).toBe(false);
  });
});

describe("codexFinalizeBody — leading instructions layout (GPT-6.2+)", () => {
  const CODEX = "You are Codex, based on GPT-6.\nSecond line.";
  const astra = (over: Record<string, any> = {}) => base({ model: "gpt-6.3-astra", ...over });
  const user = { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] };

  it("moves the template into the FIRST developer message and removes the top-level field", () => {
    const out = codexFinalizeBody(astra(), { model: "gpt-6.3-astra", modelInstructions: CODEX });
    expect(out).not.toHaveProperty("instructions");
    expect(out.input[0]).toEqual({ type: "message", role: "developer", content: [{ type: "input_text", text: CODEX }] });
    expect(out.input[1]).toEqual(user);
  });

  it("keeps the client's instructions verbatim as the NEXT developer message", () => {
    const out = codexFinalizeBody(astra({ instructions: "client rules\nmore" }), { model: "gpt-6.3-astra", modelInstructions: CODEX });
    expect(out).not.toHaveProperty("instructions");
    expect(out.input[0].content[0].text).toBe(CODEX);
    expect(out.input[1]).toEqual({ type: "message", role: "developer", content: [{ type: "input_text", text: "client rules\nmore" }] });
    expect(out.input[2]).toEqual(user);
  });

  it("does NOT inject the template twice when the client's instructions ARE the full template", () => {
    const out = codexFinalizeBody(astra({ instructions: CODEX }), { model: "gpt-6.3-astra", modelInstructions: CODEX });
    expect(out).not.toHaveProperty("instructions");
    expect(out.input).toHaveLength(2);
    expect(out.input.filter((i: any) => i.role === "developer")).toHaveLength(1);
    expect(out.input[0].content[0].text).toBe(CODEX);
  });

  it("keeps a client prompt that shares the template's first line but differs in the body", () => {
    // The legacy layout drops this on a first-line match. The leading layout
    // must not: silently discarding part of what the client said changes
    // model behaviour, and this exact case is excluded from the A/B.
    const out = codexFinalizeBody(astra({ instructions: "You are Codex, based on GPT-6.\nDIFFERENT tail" }), { model: "gpt-6.3-astra", modelInstructions: CODEX });
    expect(out.input).toHaveLength(3);
    expect(out.input[1].content[0].text).toBe("You are Codex, based on GPT-6.\nDIFFERENT tail");
  });

  it("does not prepend a blank client prompt, but still removes the top-level field", () => {
    const out = codexFinalizeBody(astra({ instructions: "   " }), { model: "gpt-6.3-astra", modelInstructions: CODEX });
    expect(out).not.toHaveProperty("instructions");
    expect(out.input).toHaveLength(2);
    expect(out.input[0].content[0].text).toBe(CODEX);
  });

  it("treats a non-string client instructions field as absent (same as the legacy layout)", () => {
    // Pinned on purpose: only a STRING is ever carried into input. Anything
    // else (an array, null, a number) is dropped exactly as the legacy layout
    // overwrote it, so the two layouts cannot diverge on malformed input.
    for (const bad of [null, 123, [{ type: "input_text", text: "x" }], { text: "x" }]) {
      const out = codexFinalizeBody(astra({ instructions: bad }), { model: "gpt-6.3-astra", modelInstructions: CODEX });
      expect(out).not.toHaveProperty("instructions");
      expect(out.input).toHaveLength(2);
      expect(out.input[0].content[0].text).toBe(CODEX);
      expect(out.input[1]).toEqual(user);
    }
  });

  it("leaves the client's field exactly as arrived when no template is synced", () => {
    const present = codexFinalizeBody(astra({ instructions: "client rules" }), { model: "gpt-6.3-astra" });
    expect(present.instructions).toBe("client rules");
    expect(present.input).toEqual([user]);
    const blank = codexFinalizeBody(astra({ instructions: "client rules" }), { model: "gpt-6.3-astra", modelInstructions: "   " });
    expect(blank.instructions).toBe("client rules");
    expect(blank.input).toEqual([user]);
    const absent = codexFinalizeBody(astra(), { model: "gpt-6.3-astra" });
    expect(absent).not.toHaveProperty("instructions");
    expect(absent.input).toEqual([user]);
  });

  it("preserves normalized Responses guidance and only merges full duplicates", () => {
    const opts = { model: "gpt-6.3-astra", modelInstructions: CODEX };
    for (const system of [CODEX, "own", "  other  "]) {
      const body = astra({ instructions: "own", system, input: "hi" });
      const out = codexFinalizeBody(body, opts);
      expect(out).not.toHaveProperty("system");
      expect(out.input.map((x: any) => x.content[0].text)).toEqual(
        [...new Set([CODEX, "own", system]), "hi"],
      );
      expect(body.system).toBe(system);
      expect(codexFinalizeBody(body, { model: opts.model }).system).toBe(system);
      expect(codexFinalizeBody(body, { ...opts, model: "gpt-6.1-sol" }).system).toBe(system);
    }
  });

  it("leaves history order untouched: the template is prepended, nothing is re-scanned", () => {
    const history = [
      { type: "message", role: "developer", content: [{ type: "input_text", text: CODEX }] },
      user,
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
    ];
    const out = codexFinalizeBody(astra({ input: history }), { model: "gpt-6.3-astra", modelInstructions: CODEX });
    expect(out.input).toHaveLength(4);
    expect(out.input.slice(1)).toEqual(history);
  });

  it("keeps the legacy layout byte-for-byte for a model outside the gate", () => {
    const legacy = codexFinalizeBody(base({ model: "gpt-6.1-sol", instructions: "client rules" }), { model: "gpt-6.1-sol", modelInstructions: CODEX });
    expect(legacy.instructions).toBe(CODEX);
    expect(legacy.input[0].role).toBe("developer");
    expect(legacy.input[0].content[0].text).toBe("client rules");
  });

  it("keeps the legacy layout when the caller passes no model at all", () => {
    const out = codexFinalizeBody(base({ model: "gpt-6.3-astra", instructions: "client rules" }), { modelInstructions: CODEX });
    expect(out.instructions).toBe(CODEX);
  });
});

describe("codexFinalizeBody — cache key across the two layouts", () => {
  const CODEX = "You are Codex, based on GPT-6.\nSecond line.";
  const user = { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] };

  it("derives the SAME key in both layouts for identical conversation content", () => {
    // The anchor is the APPLIED template + first user turn + session id. The
    // leading layout removes out.instructions, so a field-equality anchor
    // would silently drop the template and reset keys on every sync.
    const opts = { modelInstructions: CODEX, sessionId: "s1" };
    const legacy = codexFinalizeBody(base({ model: "gpt-6.1-sol", input: [user] }), { ...opts, model: "gpt-6.1-sol" });
    const leading = codexFinalizeBody(base({ model: "gpt-6.3-astra", input: [user] }), { ...opts, model: "gpt-6.3-astra" });
    expect(leading.prompt_cache_key).toBe(legacy.prompt_cache_key);
    expect(leading.prompt_cache_key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("still changes the key when the applied template changes (leading layout)", () => {
    const a = codexFinalizeBody(base({ model: "gpt-6.3-astra", input: [user] }), { model: "gpt-6.3-astra", modelInstructions: "codex-a", sessionId: "s1" });
    const b = codexFinalizeBody(base({ model: "gpt-6.3-astra", input: [user] }), { model: "gpt-6.3-astra", modelInstructions: "codex-b", sessionId: "s1" });
    expect(a.prompt_cache_key).not.toBe(b.prompt_cache_key);
  });

  it("ignores a drifting client preamble in the leading layout too", () => {
    const turn = (marker: string) => codexFinalizeBody(base({
      model: "gpt-6.3-astra",
      instructions: `client prompt ${marker}`,
      input: [
        { type: "message", role: "developer", content: [{ type: "input_text", text: `volatile ${marker}` }] },
        user,
      ],
    }), { model: "gpt-6.3-astra", modelInstructions: CODEX });
    expect(turn("t2").prompt_cache_key).toBe(turn("t1").prompt_cache_key);
  });

  it("does not anchor on the client's prompt when no template is synced (leading-layout model)", () => {
    const turn = (marker: string) => codexFinalizeBody(base({
      model: "gpt-6.3-astra", instructions: `client prompt ${marker}`, input: [user],
    }), { model: "gpt-6.3-astra", modelInstructions: "   " });
    expect(turn("t2").prompt_cache_key).toBe(turn("t1").prompt_cache_key);
  });

  it("passes a client-supplied prompt_cache_key through untouched in the leading layout", () => {
    const out = codexFinalizeBody(base({ model: "gpt-6.3-astra", prompt_cache_key: "client-key" }), { model: "gpt-6.3-astra", modelInstructions: CODEX, sessionId: "s1" });
    expect(out.prompt_cache_key).toBe("client-key");
    expect(codexSessionKey(out)).toBe("client-key");
  });

  it("does not mutate the caller's body in the leading layout", () => {
    const body = base({ model: "gpt-6.3-astra", instructions: "client rules", input: [user] });
    const snapshot = JSON.stringify(body);
    codexFinalizeBody(body, { model: "gpt-6.3-astra", modelInstructions: CODEX });
    expect(JSON.stringify(body)).toBe(snapshot);
  });
});

describe("codexFinalizeBody — prompt_cache_key and session key", () => {
  it("keeps a client-supplied prompt_cache_key verbatim", () => {
    const out = codexFinalizeBody(base({ prompt_cache_key: "client-key" }));
    expect(out.prompt_cache_key).toBe("client-key");
    expect(codexSessionKey(out)).toBe("client-key");
  });

  it("derives a stable 8-4-4-4-12 key for the same conversation across turns", () => {
    const turn1 = codexFinalizeBody(base({ input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "a" }] }] }), { sessionId: "s1" });
    const turn2 = codexFinalizeBody(base({
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "a" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "b" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "c" }] },
      ],
    }), { sessionId: "s1" });
    expect(turn1.prompt_cache_key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(turn2.prompt_cache_key).toBe(turn1.prompt_cache_key);
  });

  it("derives a DIFFERENT key for a different session", () => {
    const a = codexFinalizeBody(base(), { sessionId: "s1" });
    const b = codexFinalizeBody(base(), { sessionId: "s2" });
    expect(a.prompt_cache_key).not.toBe(b.prompt_cache_key);
  });

  it("regenerates prompt_cache_key when the client value is whitespace-only", () => {
    const out = codexFinalizeBody(base({ prompt_cache_key: "   " }));
    expect(out.prompt_cache_key).not.toBe("   ");
    expect(typeof out.prompt_cache_key).toBe("string");
    expect(out.prompt_cache_key.length).toBeGreaterThan(0);
  });

  // 2026-11-02 production incident: pi sessions that did NOT carry
  // x-session-affinity fell into the degenerate key path, which hashed
  // input[0] — the client's own system prompt prepended as a developer
  // message. Claude-Code-style clients re-generate that first block every
  // turn (date/env/todos), so the key changed every turn, the backend saw a
  // new conversation each time, and only the fixed Codex instructions
  // (~3968 tokens) hit cache. Measured: 177 requests at 10% hit vs 2518
  // session-keyed requests at 94.7%; a repro with a dynamic first block hit 0%.
  const dynamicPreamble = (marker: string) => ({
    input: [
      { type: "message", role: "developer", content: [{ type: "input_text", text: `volatile ${marker}` }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "a" }] },
    ],
  });

  it("ignores a per-turn volatile developer preamble when no session id is given", () => {
    const turn1 = codexFinalizeBody(base(dynamicPreamble("turn-1")));
    const turn2 = codexFinalizeBody(base(dynamicPreamble("turn-2")));
    // The conversation's first user turn and instructions are identical, so
    // the cache key MUST be identical — otherwise the prefix cache resets.
    expect(turn2.prompt_cache_key).toBe(turn1.prompt_cache_key);
    expect(turn1.prompt_cache_key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("still separates different first user turns in the degenerate path", () => {
    const a = codexFinalizeBody(base({ input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "first" }] }] }));
    const b = codexFinalizeBody(base({ input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "second" }] }] }));
    expect(a.prompt_cache_key).not.toBe(b.prompt_cache_key);
  });

  it("keeps the degenerate key stable across turns of the same conversation", () => {
    const turn1 = codexFinalizeBody(base(dynamicPreamble("x")));
    const turn2 = codexFinalizeBody(base({
      input: [
        ...dynamicPreamble("later").input,
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "b" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "c" }] },
      ],
    }));
    expect(turn2.prompt_cache_key).toBe(turn1.prompt_cache_key);
  });

  it("derives a deterministic degenerate key when there is no user turn (constant, not random)", () => {
    // Unsynced + sessionless + no user turn collapses to one shared key:
    // deterministic (never a per-turn random id, which would kill caching).
    const a = codexFinalizeBody(base({ input: [] }));
    const b = codexFinalizeBody(base({ input: [] }));
    expect(a.prompt_cache_key).toBe(b.prompt_cache_key);
  });

  it("keeps the session-keyed key stable across a volatile developer preamble too", () => {
    // MINOR-2 regression: 1.0.9 folded the preamble into the hashed parts
    // even when seeded with a session id, so session-keyed drifting clients
    // churned keys too. The session id is now the whole seed.
    const turn1 = codexFinalizeBody(base(dynamicPreamble("turn-1")), { sessionId: "s1" });
    const turn2 = codexFinalizeBody(base(dynamicPreamble("turn-2")), { sessionId: "s1" });
    expect(turn2.prompt_cache_key).toBe(turn1.prompt_cache_key);
  });

  it("keeps the sessionless key stable when synced instructions are fixed but the client preamble drifts", () => {
    // MINOR-3 regression: model sync has run (official instructions applied),
    // yet the client prepends a different developer message every turn. The
    // anchor must skip that preamble while keeping the official block.
    const turn1 = codexFinalizeBody(base({
      instructions: "client prompt turn 1",
      input: [
        { type: "message", role: "developer", content: [{ type: "input_text", text: "volatile 1" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "a" }] },
      ],
    }), { modelInstructions: "CODEX" });
    const turn2 = codexFinalizeBody(base({
      instructions: "client prompt turn 2",
      input: [
        { type: "message", role: "developer", content: [{ type: "input_text", text: "volatile 2" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "a" }] },
      ],
    }), { modelInstructions: "CODEX" });
    expect(turn2.prompt_cache_key).toBe(turn1.prompt_cache_key);
  });

  it("does not let an unsynced client instructions drift the key", () => {
    // Model sync has not run: finalizeInstructions leaves the CLIENT's own
    // instructions in place (both are non-empty and differ from each other),
    // and those instructions must not be hashed — the official Codex
    // instructions are the only stable anchor, and their absence degrades the
    // key to the first-user-turn anchor alone.
    const turn1 = codexFinalizeBody(base({
      instructions: "client prompt turn 1",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "a" }] }],
    }), { modelInstructions: "   " });
    const turn2 = codexFinalizeBody(base({
      instructions: "client prompt turn 2",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "a" }] }],
    }), { modelInstructions: "   " });
    expect(turn2.prompt_cache_key).toBe(turn1.prompt_cache_key);
  });

  it("keeps the two anchoring paths disjoint: synced instructions change the key", () => {
    // With official instructions present they ARE part of the anchor, so a
    // different model family (different instructions) must not share a key.
    const a = codexFinalizeBody(base({ input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "a" }] }] }), { modelInstructions: "codex-a" });
    const b = codexFinalizeBody(base({ input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "a" }] }] }), { modelInstructions: "codex-b" });
    expect(a.prompt_cache_key).not.toBe(b.prompt_cache_key);
  });
});

describe("codexFinalizeBody — purity", () => {
  it("never mutates the shared input body", () => {
    const body = base({
      store: true, stream: false, temperature: 1,
      input: [{ type: "message", role: "system", id: "x", content: [{ type: "input_text", text: "a" }] }],
      reasoning: { effort: "ultra" },
    });
    const snapshot = JSON.stringify(body);
    codexFinalizeBody(body, { modelInstructions: "Codex" });
    expect(JSON.stringify(body)).toBe(snapshot);
  });

  it("returns a deep copy: mutating the output leaves the input untouched", () => {
    const body = base();
    const out = codexFinalizeBody(body);
    (out.input[0].content[0] as any).text = "changed";
    expect(body.input[0].content[0].text).toBe("hi");
  });

  it("tolerates non-object input", () => {
    expect(codexFinalizeBody(null).store).toBe(false);
    expect(codexFinalizeBody("nope").stream).toBe(true);
  });
});

describe("finalize-body — unknown top-level item fields", () => {
  it("strips the top-level thinking field from input items (backend rejects it with 400 unknown_parameter)", () => {
    const body: any = codexFinalizeBody(base({
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "4" }],
          thinking: { content: "silent", signature: "sig" },
        },
        { type: "message", role: "user", content: [{ type: "input_text", text: "done" }] },
      ],
    }));
    const input = body.input as any[];
    expect(input).toHaveLength(3);
    for (const item of input) expect(item.thinking).toBeUndefined();
  });
});
