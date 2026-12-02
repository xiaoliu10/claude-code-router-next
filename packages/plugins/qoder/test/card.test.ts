import { describe, expect, it, vi } from "vitest";
import { mount as mountCard, unmount as unmountCard } from "../src/card-entry";

/**
 * Card seam test for the two-site layout. The host bridge is a double, but the
 * card module under test is the real one: this pins the things the CN change
 * actually introduced —
 *   1. each section calls its OWN bridge prefix (`/…` vs `/cn/…`),
 *   2. `onBusy` stays a balanced counting semaphore across sections,
 *   3. a re-render triggered by the other section never wipes a half-typed PAT.
 */

class El {
  tag: string; children: El[] = []; textContent = ""; className = ""; type = "";
  attrs: Record<string, string> = {}; value = ""; disabled = false;
  onclick?: () => void; oninput?: () => void; onkeydown?: (e: any) => void; onchange?: () => void;
  constructor(tag: string) { this.tag = tag; }
  append(...nodes: El[]) { this.children.push(...nodes); }
  appendChild(child: El): El { this.children.push(child); return child; }
  prepend(...nodes: El[]) { this.children.unshift(...nodes); }
  replaceChildren(...nodes: El[]) { this.children = [...nodes]; }
  remove() {}
  setAttribute(key: string, value: string) { this.attrs[key] = value; }
  getAttribute(key: string) { return this.attrs[key] ?? null; }
  addEventListener() {}
  removeEventListener() {}
  querySelector(): El | null { return null; }
  focus() {}
  scrollIntoView() {}
  get firstChild(): El | null { return this.children[0] ?? null; }
  get lastChild(): El | null { return this.children.at(-1) ?? null; }
  set innerHTML(_value: string) {}
}

// The card builds elements through the global document factory; give the test
// a double that returns the recording El above (createElementNS backs the
// inline lucide svg copies used by the unified model chips).
(globalThis as any).document = {
  createElement: (tag: string) => new El(tag),
  createElementNS: (_ns: string, tag: string) => new El(tag),
};

const walk = (node: El, visit: (el: El) => void): void => { visit(node); for (const child of node.children) walk(child, visit); };
const all = (root: El, predicate: (el: El) => boolean): El[] => {
  const out: El[] = []; walk(root, el => { if (predicate(el)) out.push(el); }); return out;
};
const text = (root: El): string => { let out = ""; walk(root, el => { out += el.textContent + " "; }); return out; };
// Concatenate a subtree's text without separators, for labels built from
// several inline spans (hidden-model rows: display name + " (id)" suffix).
const joined = (root: El): string => { let out = root.textContent; for (const child of root.children) out += joined(child); return out; };
const buttonNamed = (root: El, label: string): El | undefined =>
  all(root, el => el.tag === "button" && el.textContent === label)[0];
const byAriaLabel = (root: El, label: string): El | undefined =>
  all(root, el => el.tag === "button" && el.attrs?.["aria-label"] === label)[0];
const passwordInputs = (root: El): El[] => all(root, el => el.tag === "input" && el.type === "password");

function mountCardIn(props: any) {
  const el: any = new El("div");
  mountCard(el, props);
  return el as El;
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe("Qoder card: two independent site sections", () => {
  it("calls each site's own bridge prefix and never crosses them", async () => {
    const calls: string[] = [];
    const busy: boolean[] = [];
    const el = mountCardIn({
      callApi: async (path: string) => {
        calls.push(path);
        return path.endsWith("/status") ? { status: "not_connected", models: [] } : {};
      },
      locale: "en", locales: {}, plugin: { name: "qoder", version: "0.1.0" },
      disabled: false, acquireManagement: () => () => {}, onBusy: (b: boolean) => busy.push(b),
      log: console,
    });
    await flush(); await flush();

    expect(calls).toContain("/status");
    expect(calls).toContain("/cn/status");
    // No CN section ever used an intl path and vice versa.
    for (const path of calls) expect(path === "/status" || path.startsWith("/cn/")).toBe(true);
    const body = text(el);
    expect(body).toContain("Qoder Subscription");
    expect(body).toContain("Qoder CN");
    unmountCard(el);
  });

  it("keeps onBusy balanced and disables both sections while one is acting", async () => {
    let resolveSync!: () => void;
    const gate = new Promise<void>(resolve => { resolveSync = resolve; });
    const busy: boolean[] = [];
    const el = mountCardIn({
      callApi: async (path: string) => {
        if (path === "/sync") { await gate; return {}; }
        return { status: "connected", models: [{ id: "m1", context: 1000, hidden: false }] };
      },
      locale: "en", locales: {}, plugin: { name: "qoder", version: "0.1.0" },
      disabled: false, acquireManagement: () => () => {}, onBusy: (b: boolean) => busy.push(b),
      log: console,
    });
    await flush(); await flush();

    const sync = buttonNamed(el, "Refresh models");
    expect(sync).toBeTruthy();
    sync!.onclick!();
    await flush();

    // true was reported once; while the action is in flight BOTH sections' buttons are disabled
    expect(busy.filter(Boolean)).toHaveLength(1);
    // The host's onBusy is a COUNTING semaphore (+1 on true, -1 on false), so
    // the release must emit `false` — emitting a "current busy state" instead
    // would unbalance the counter. The mutual-exclusion lease means the two
    // sections are never busy together, which is why asserting the sequence is
    // a contract guard rather than a repro of an observable double-count.
    expect(busy).toEqual([true]);
    const disabledButtons = all(el, item => item.tag === "button" && item.disabled);
    expect(disabledButtons.length).toBeGreaterThan(1);

    resolveSync();
    await flush(); await flush();
    // balanced: the release must emit exactly one `false`
    expect(busy.filter(value => value === false)).toHaveLength(1);
    unmountCard(el);
  });

  it("puts the divider only between the two site sections (no unscanned first: variant)", async () => {
    const el = mountCardIn({
      callApi: async () => ({ status: "connected", models: [{ id: "m1", context: 1000, hidden: false }] }),
      locale: "en", locales: {}, plugin: { name: "qoder", version: "0.3.2" },
      disabled: false, acquireManagement: () => () => {}, onBusy: () => {}, log: console,
    });
    await flush(); await flush();

    const panels = all(el, e => e.tag === "div" && e.className.includes("sm:justify-between"));
    expect(panels).toHaveLength(2);
    // First (intl) section: no top rule flush against the card's rounded edge.
    expect(panels[0].className).not.toContain("border-t");
    expect(panels[0].className).not.toContain("first:");
    // Second (CN) section: divider above it.
    expect(panels[1].className).toContain("border-t");
    expect(panels[1].className).toContain("border-border");
    unmountCard(el);
  });

  it("renders connected management actions with the unified outline vocabulary", async () => {
    const el = mountCardIn({
      callApi: async () => ({ status: "connected", models: [{ id: "m1", context: 1000, hidden: false }] }),
      locale: "en", locales: {}, plugin: { name: "qoder", version: "0.3.2" },
      disabled: false, acquireManagement: () => () => {}, onBusy: () => {}, log: console,
    });
    await flush(); await flush();

    // sync/usage/disconnect/refresh render on BOTH connected sections.
    for (const label of ["Refresh models", "Refresh quota", "Disconnect", "Refresh status"]) {
      const found = all(el, e => e.tag === "button" && e.textContent === label);
      expect(found.length).toBeGreaterThan(0);
      for (const b of found) {
        expect(b.className).toContain("rounded-xl");
        expect(b.className).toContain("backdrop-blur-md");
        expect(b.className).toContain("active:scale-95");
        // Outline skin + full-width column row sizing.
        expect(b.className).toContain("border-input");
        expect(b.className).toContain("h-8");
        expect(b.className).toContain("w-full");
        // The old filled secondary style must be gone (that was the visual mismatch).
        expect(b.className).not.toContain("bg-secondary");
        expect(b.className).not.toContain("rounded-md");
      }
    }
    unmountCard(el);
  });

  it("renders the PAT connect action as the unified primary variant on both sites", async () => {
    const el = mountCardIn({
      callApi: async () => ({ status: "not_connected", models: [] }),
      locale: "en", locales: {}, plugin: { name: "qoder", version: "0.3.2" },
      disabled: false, acquireManagement: () => () => {}, onBusy: () => {}, log: console,
    });
    await flush(); await flush();

    // One Connect per site (intl + CN). Login/connect is the card's primary CTA.
    const connect = all(el, e => e.tag === "button" && e.textContent === "Connect");
    expect(connect).toHaveLength(2);
    for (const b of connect) {
      expect(b.className).toContain("bg-primary");
      expect(b.className).toContain("text-primary-foreground");
      expect(b.className).toContain("rounded-xl");
      // Primary must NOT carry the outline skin — that mix is the drift this
      // contract exists to catch.
      expect(b.className).not.toContain("backdrop-blur-md");
      expect(b.className).not.toContain("bg-secondary");
    }
    unmountCard(el);
  });

  it("does not wipe a half-typed PAT when the other section re-renders", async () => {
    // Both statuses resolve normally; the CN section is held back on its SECOND
    // read so its landing lands mid-typing.
    let cnCalls = 0;
    let resolveCn!: (value: any) => void;
    const heldCn = new Promise<any>(resolve => { resolveCn = resolve; });
    const el = mountCardIn({
      callApi: async (path: string) => {
        if (path === "/cn/status") {
          cnCalls += 1;
          return cnCalls === 1 ? { status: "not_connected", models: [] } : heldCn;
        }
        return { status: "not_connected", models: [] };
      },
      locale: "en", locales: {}, plugin: { name: "qoder", version: "0.1.0" },
      disabled: false, acquireManagement: () => () => {}, onBusy: () => {},
      log: console,
    });
    await flush(); await flush();

    let inputs = passwordInputs(el);
    expect(inputs).toHaveLength(2);
    inputs[0].value = "pt-typing";
    inputs[0].oninput?.();

    // A CN action re-reads /cn/status and re-renders the whole card.
    const refreshCn = all(el, item => item.tag === "button" && item.textContent === "Refresh status").at(-1);
    expect(refreshCn).toBeTruthy();
    refreshCn!.onclick?.();
    await flush();
    resolveCn({ status: "not_connected", models: [] });
    await flush(); await flush();

    inputs = passwordInputs(el);
    expect(inputs).toHaveLength(2);
    // The draft survives its section's re-render and never leaks into CN's form.
    expect(inputs[0].value).toBe("pt-typing");
    expect(inputs[1].value).toBe("");
    unmountCard(el);
  });
});

describe("Qoder card auto check-in", () => {
  it.each([
    ["en", "claimed", "Auto: claimed today"], ["en", "done", "Auto: already claimed"],
    ["en", "inactive", "Auto: no campaign"], ["en", "ineligible", "Auto: unavailable"],
    ["en", "failed", "Auto: failed"], ["zh", "claimed", "自动签到：今天已领"],
    ["zh", "done", "自动签到：今日已签"], ["zh", "inactive", "自动签到：今日无活动"],
    ["zh", "ineligible", "自动签到：不可用"], ["zh", "failed", "自动签到："],
  ])("renders %s automatic %s in both action columns", async (locale, outcome, expected) => {
    const at = new Date().toISOString();
    const el = mountCardIn({
      callApi: async () => ({ status: "connected", models: [], autoCheckin: { lastAttemptAt: at,
        lastAttemptDate: at.slice(0, 10), retryCount: 0, lastResult: { outcome, at } } }),
      locale, locales: {}, disabled: false, acquireManagement: () => () => {}, log: console,
    });
    await flush();
    const panels = all(el, e => e.tag === "div" && e.className.includes("sm:justify-between"));
    expect(panels).toHaveLength(2);
    for (const panel of panels) {
      const actions = panel.children[1];
      expect(text(actions)).toContain(expected);
      if (outcome === "failed") expect(text(actions)).toContain(locale === "en" ? ", retrying" : "失败，将重试");
      expect(buttonNamed(actions, locale === "en" ? "Check in" : "签到")).toBeTruthy();
    }
    unmountCard(el);
  });

  it("hides the auto line before the first attempt and refreshes it after manual check-in", async () => {
    let autoCheckin: any;
    const el = mountCardIn({
      callApi: async (path: string) => {
        if (path.endsWith("/checkin")) {
          const at = new Date().toISOString();
          autoCheckin = { lastAttemptAt: at, lastAttemptDate: at.slice(0, 10), retryCount: 0, lastResult: { outcome: "done", at } };
          return { outcome: "done" };
        }
        return { status: "connected", models: [], autoCheckin };
      },
      locale: "en", locales: {}, disabled: false, acquireManagement: () => () => {}, log: console,
    });
    await flush();
    expect(text(el)).not.toContain("Auto:");
    buttonNamed(el, "Check in")!.onclick!();
    await flush();
    expect(text(el)).toContain("Auto: already claimed");
    unmountCard(el);
  });

  it("stops advertising retries when the daily budget is exhausted", async () => {
    const at = new Date().toISOString();
    const el = mountCardIn({
      callApi: async () => ({ status: "connected", models: [], autoCheckin: { lastAttemptAt: at,
        lastAttemptDate: at.slice(0, 10), retryCount: 5, lastResult: { outcome: "failed", at } } }),
      locale: "en", locales: {}, disabled: false, acquireManagement: () => () => {}, log: console,
    });
    await flush();
    expect(text(el)).toContain("Auto: failed");
    expect(text(el)).not.toContain("retrying");
    unmountCard(el);
  });
});

describe("Qoder card check-in", () => {
  it.each([
    ["en", "claimed", "+12 credits"], ["en", "done", "Already claimed today"],
    ["en", "inactive", "No campaign today"], ["en", "ineligible", "Unavailable"], ["en", "failed", "Check-in failed: Claim: HTTP 502"],
    ["zh", "claimed", "+12 积分"], ["zh", "done", "今日已领"],
    ["zh", "inactive", "今日无活动"], ["zh", "ineligible", "不可用"], ["zh", "failed", "签到失败: Claim: HTTP 502"],
  ])("renders %s %s and disables the pending action", async (locale, outcome, expected) => {
    let resolve!: (value: unknown) => void;
    const pending = new Promise(r => { resolve = r; });
    const calls: string[] = [];
    const el = mountCardIn({
      callApi: async (path: string) => { calls.push(path); return path.endsWith("/checkin") ? pending : { status: "connected", models: [] }; },
      locale, locales: {}, disabled: false, acquireManagement: () => () => {}, onBusy: () => {}, log: console,
    });
    await flush();
    // Workbuddy-style full-width labelled row, not an icon-style action.
    const label = locale === "zh" ? "签到" : "Check in";
    const pendingLabel = locale === "zh" ? "签到中…" : "Checking in…";
    const buttons = all(el, e => e.tag === "button" && e.textContent === label);
    // Both sites claim with the PAT job token, so both sections offer the action.
    expect(buttons).toHaveLength(2);
    expect(buttons[0].className).toContain("w-full");
    // Unified workbuddy/codex vocabulary (outline row), not a bespoke style.
    expect(buttons[0].className).toContain("rounded-xl");
    expect(buttons[0].className).toContain("backdrop-blur-md");
    expect(buttons[0].className).toContain("active:scale-95");
    expect(buttons[0].className).toContain("h-8");
    expect(text(el)).not.toContain(locale === "zh" ? "桌面端" : "Qoder desktop");
    buttons[1].onclick?.();
    await flush();
    // Only the clicked CN action swaps to the pending label; the international
    // section keeps its own idle button while the card-wide lease is held.
    // Every render rebuilds the panels, so the CN column is re-queried each time.
    const cnActions = () => all(el, e => e.tag === "div" && e.className.includes("sm:justify-between"))[1].children[1];
    expect(buttonNamed(cnActions(), label)).toBeUndefined();
    const inFlight = buttonNamed(cnActions(), pendingLabel);
    expect(inFlight?.disabled).toBe(true);
    expect(inFlight?.attrs["aria-busy"]).toBe("true");
    expect(calls).toContain("/cn/checkin"); expect(calls).not.toContain("/checkin");
    resolve({ outcome, credit: 12, message: "Claim: HTTP 502" });
    await flush(); await flush();
    expect(text(cnActions())).toContain(expected);
    const note = all(cnActions(), e => e.tag === "p" && e.attrs?.role === "status");
    expect(note.length).toBeGreaterThan(0);
    expect(buttonNamed(cnActions(), label)?.disabled).toBe(false);
    unmountCard(el);
  });
  it("leaves no pending state when the management lease is refused", async () => {
    const calls: string[] = [];
    let hostRender: (() => void) | undefined;
    const el = mountCardIn({
      callApi: async (path: string) => { calls.push(path); return { status: "connected", models: [] }; },
      locale: "en", locales: {}, disabled: false, acquireManagement: () => null, onBusy: () => {}, log: console,
      onHostChange: (render: () => void) => { hostRender = render; return () => {}; },
    });
    await flush();
    buttonNamed(el, "Check in")!.onclick!();
    await flush();
    expect(calls).not.toContain("/checkin");
    // A refused click leaves no request in flight, so a later unrelated host
    // re-render must not surface a phantom "Checking in…" action.
    hostRender!();
    expect(buttonNamed(el, "Checking in…")).toBeUndefined();
    expect(buttonNamed(el, "Check in")).toBeTruthy();
    unmountCard(el);
  });

  it("claims from the international section through its own route prefix", async () => {
    const calls: string[] = [];
    const el = mountCardIn({
      callApi: async (path: string) => { calls.push(path); return path.endsWith("/checkin") ? { outcome: "claimed", credit: 100 } : { status: "connected", models: [] }; },
      locale: "en", locales: {}, disabled: false, acquireManagement: () => () => {}, onBusy: () => {}, log: console,
    });
    await flush();
    const buttons = all(el, e => e.tag === "button" && e.textContent === "Check in");
    expect(buttons).toHaveLength(2);
    buttons[0].onclick?.();
    await flush(); await flush();
    expect(calls).toContain("/checkin");
    expect(calls).not.toContain("/cn/checkin");
    const panels = all(el, e => e.tag === "div" && e.className.includes("sm:justify-between"));
    expect(text(panels[0].children[1])).toContain("+100 credits");
    expect(text(panels[1].children[1])).not.toContain("+100 credits");
    unmountCard(el);
  });

  it("shows a localized failure when the bridge rejects", async () => {
    const el = mountCardIn({
      callApi: async (path: string) => { if (path.endsWith("/checkin")) throw new Error("secret"); return { status: "connected", models: [] }; },
      locale: "zh", locales: {}, disabled: false, acquireManagement: () => () => {}, log: console,
    });
    await flush(); buttonNamed(el, "签到")?.onclick?.(); await flush();
    expect(text(el)).toContain("签到失败"); expect(text(el)).not.toContain("secret");
    unmountCard(el);
  });
});

describe("Qoder card: unified model list (workbuddy/codex parity)", () => {
  const mixedModels = [
    { id: "glm-visible", name: "GLM", context: 128000, free: false, hidden: false },
    { id: "kimi-hidden", name: "Kimi", context: 256000, free: true, hidden: true },
    { id: "qoder-free", name: "Free", context: 0, free: true, hidden: false },
  ];

  function mountedWithModels(models: any[], locale = "en") {
    return mountCardIn({
      callApi: async (path: string) => (path.endsWith("/status") ? { status: "connected", models } : {}),
      locale, locales: {}, plugin: { name: "qoder", version: "0.1.0" },
      disabled: false, acquireManagement: () => () => {}, onBusy: () => {},
      log: console,
    });
  }

  it("shows the total count in a definition row and renders visible models as chips", async () => {
    const el = mountedWithModels(mixedModels);
    await flush(); await flush();
    const body = text(el);
    // The count covers all Qoder models, including hidden ones.
    expect(body).toContain("3 models");
    expect(all(el, item => item.tag === "dt" && item.textContent === "Models")).toHaveLength(2);
    // Qoder-specific metadata stays: context window + free flag as chip suffixes.
    // Chips carry the subscription display name (upstream `name`), not the raw
    // routing id; the id rides along as the chip title for verification.
    expect(body).toContain("GLM");
    expect(body).toContain("Free");
    expect(body).not.toContain("glm-visible");
    expect(body).toContain("128000");
    expect(body).toContain("free");
    expect(all(el, item => item.tag === "span" && item.textContent === "GLM")[0]?.attrs.title).toBe("glm-visible");
    // Only visible models get a chip hide control; the hidden one is not a chip.
    expect(byAriaLabel(el, "Hide glm-visible")).toBeTruthy();
    expect(byAriaLabel(el, "Hide kimi-hidden")).toBeUndefined();
    // Hidden models collapse into a counted details list (workbuddy parity)
    // that keeps both the display name and the routing id.
    expect(body).toContain("Hidden models (1)");
    expect(all(el, item => item.tag === "li").some(li => joined(li).includes("Kimi (kimi-hidden)"))).toBe(true);
    unmountCard(el);
  });

  it("renders the unified keys from the zh bundle", async () => {
    const el = mountedWithModels(mixedModels, "zh");
    await flush(); await flush();
    const body = text(el);
    expect(body).toContain("3 个模型");
    expect(body).toContain("已隐藏模型（1）");
    expect(all(el, item => item.tag === "li").some(li => joined(li).includes("Kimi (kimi-hidden)"))).toBe(true);
    expect(byAriaLabel(el, "隐藏 glm-visible")).toBeTruthy();
    expect(byAriaLabel(el, "恢复 kimi-hidden")).toBeTruthy();
    unmountCard(el);
  });

  it("restores the raw routing id when the upstream name is missing or blank", async () => {
    const models = [
      { id: "legacy-only", context: 0, hidden: false },
      { id: "blank-name", name: "   ", context: 0, hidden: false },
      { id: "legacy-hidden", hidden: true },
    ];
    const el = mountedWithModels(models);
    await flush(); await flush();
    const body = text(el);
    expect(body).toContain("legacy-only");
    expect(body).toContain("blank-name");
    // No title and no "(id)" suffix when the display name IS the id.
    expect(all(el, item => item.tag === "span" && item.textContent === "legacy-only")[0]?.attrs.title).toBeUndefined();
    expect(all(el, item => item.tag === "li").some(li => joined(li).includes("legacy-hidden"))).toBe(true);
    expect(all(el, item => item.tag === "li").some(li => joined(li).includes("legacy-hidden ("))).toBe(false);
    unmountCard(el);
  });

  it("chip hide posts the per-model visibility endpoint and settles into the hidden list", async () => {
    const bodies: any[] = [];
    let models = mixedModels;
    const el = mountCardIn({
      callApi: async (path: string, init?: any) => {
        if (path.endsWith("/models/visibility")) {
          const body = JSON.parse(init.body);
          bodies.push(body);
          models = models.map(m => (m.id === body.model ? { ...m, hidden: body.hidden } : m));
          return {};
        }
        return path.endsWith("/status") ? { status: "connected", models } : {};
      },
      locale: "en", locales: {}, plugin: { name: "qoder", version: "0.1.0" },
      disabled: false, acquireManagement: () => () => {}, onBusy: () => {},
      log: console,
    });
    await flush(); await flush();

    const hide = byAriaLabel(el, "Hide glm-visible");
    expect(hide).toBeTruthy();
    hide!.onclick!();
    // The in-flight hide reports busy on exactly that chip.
    expect(byAriaLabel(el, "Hide glm-visible")?.attrs?.["aria-busy"]).toBe("true");
    await flush(); await flush();

    expect(bodies).toEqual([{ model: "glm-visible", hidden: true }]);
    // After the settle, the model moved into the counted hidden list.
    expect(text(el)).toContain("Hidden models (2)");
    unmountCard(el);
  });

  it("restore and restore-all reuse the same per-model endpoint", async () => {
    const bodies: any[] = [];
    const models = [...mixedModels, { id: "second-hidden", hidden: true }];
    const el = mountCardIn({
      callApi: async (path: string, init?: any) => {
        if (path.endsWith("/models/visibility")) bodies.push(JSON.parse(init.body));
        return path.endsWith("/status") ? { status: "connected", models } : {};
      },
      locale: "en", locales: {}, plugin: { name: "qoder", version: "0.1.0" },
      disabled: false, acquireManagement: () => () => {}, onBusy: () => {},
      log: console,
    });
    await flush(); await flush();

    expect(byAriaLabel(el, "Restore second-hidden")).toBeTruthy();
    const restore = byAriaLabel(el, "Restore kimi-hidden");
    expect(restore).toBeTruthy();
    restore!.onclick!();
    await flush(); await flush();
    expect(bodies).toEqual([{ model: "kimi-hidden", hidden: false }]);

    bodies.length = 0;
    const restoreAll = buttonNamed(el, "Restore all");
    expect(restoreAll).toBeTruthy();
    restoreAll!.onclick!();
    await flush(); await flush();
    // Restore-all loops the per-model endpoint for every hidden model.
    expect(bodies).toEqual([
      { model: "kimi-hidden", hidden: false },
      { model: "second-hidden", hidden: false },
    ]);
    unmountCard(el);
  });
});

describe("Qoder card: visibility failure recovery", () => {
  it.each([
    ["en", "Partially completed: restored 1 of 3 models."],
    ["zh", "部分完成：已恢复 1 个模型，共 3 个。"],
  ])("refreshes partial restores and reports progress in %s", async (locale, message) => {
    let models = ["first", "second", "third"].map(id => ({ id, hidden: true }));
    const calls: string[] = [];
    const busy: boolean[] = [];
    const release = vi.fn();
    const refreshConfig = vi.fn(async () => {});
    const el = mountCardIn({
      callApi: async (path: string, init?: { body: string }) => {
        calls.push(path);
        if (path === "/models/visibility") {
          const body = JSON.parse(init!.body);
          if (body.model === "second") throw new Error("request failed");
          models = models.map(model => model.id === body.model ? { ...model, hidden: body.hidden } : model);
          return {};
        }
        return { status: "connected", models };
      },
      locale, locales: {}, plugin: { name: "qoder", version: "0.1.0" },
      disabled: false, acquireManagement: () => release,
      onBusy: (value: boolean) => busy.push(value), refreshConfig, log: console,
    });
    await flush();
    calls.length = 0;
    buttonNamed(el, locale === "en" ? "Restore all" : "恢复全部")!.onclick!();
    await flush();

    expect(calls).toEqual(["/models/visibility", "/models/visibility", "/status"]);
    expect(refreshConfig).toHaveBeenCalledOnce();
    const intl = el.children[0].children[0];
    expect(byAriaLabel(intl, locale === "en" ? "Hide first" : "隐藏 first")).toBeTruthy();
    expect(byAriaLabel(intl, locale === "en" ? "Restore first" : "恢复 first")).toBeUndefined();
    expect(text(intl)).toContain(locale === "en" ? "Hidden models (2)" : "已隐藏模型（2）");
    expect(text(intl)).toContain(message);
    expect(busy).toEqual([true, false]);
    expect(release).toHaveBeenCalledOnce();

    // A new action clears the previous error while preserving the lease gate.
    buttonNamed(intl, locale === "en" ? "Refresh status" : "刷新状态")!.onclick!();
    await flush();
    expect(text(el)).not.toContain(message);
    unmountCard(el);
  });

  it("still refreshes after the first mutation and reconciliation both fail", async () => {
    const status = vi.fn(() => ({ status: "connected", models: [{ id: "only", hidden: true }] }));
    const el = mountCardIn({
      callApi: async (path: string) => {
        if (path.endsWith("/status")) return status();
        throw new Error("mutation failed");
      },
      locale: "en", locales: {}, plugin: { name: "qoder", version: "0.1.0" },
      disabled: false, acquireManagement: () => () => {}, onBusy: () => {},
      refreshConfig: async () => { throw new Error("reconcile failed"); }, log: console,
    });
    await flush();
    status.mockClear();
    buttonNamed(el, "Restore all")!.onclick!();
    await flush();
    expect(status).toHaveBeenCalledOnce();
    expect(text(el)).toContain("Management request failed");
    expect(text(el)).not.toContain("Partially completed");
    unmountCard(el);
  });

  it("omits the count row for an empty disconnected section", async () => {
    const el = mountCardIn({
      callApi: async () => ({ status: "not_connected", models: [] }),
      locale: "en", locales: {}, plugin: { name: "qoder", version: "0.1.0" },
      disabled: false, acquireManagement: () => () => {}, log: console,
    });
    await flush();
    expect(all(el, item => item.tag === "dl")).toHaveLength(0);
    expect(text(el)).toContain("Refresh models after connecting");
    unmountCard(el);
  });
});
