// Regression tests for the desktop-managed restart hint (190 incident):
// POST /api/restart answers 409 {code:"desktop_managed_service"} when the
// gateway is owned by CCR Desktop. The save before the restart has already
// succeeded, so the web UI must classify that error (isDesktopManagedRestartError)
// instead of showing the misleading "save and restart failed" toast.
// Fully isolated env: fetch is stubbed; no network, no real config.
process.env.CCR_CONFIG_DIR = "/tmp/ccr-desktop-managed-restart-tests-home";
process.env.HOME = "/tmp/ccr-desktop-managed-restart-tests-home";
process.env.TMPDIR = "/tmp/ccr-desktop-managed-restart-tests-home/tmp";

import { test } from "node:test";
import assert from "node:assert/strict";

const ORIGIN = "http://127.0.0.1:3456";
(globalThis as any).location = { origin: ORIGIN };
const storage = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    removeItem: (key: string) => storage.delete(key),
    setItem: (key: string, value: string) => storage.set(key, value),
  },
  window: { location: { search: "" }, dispatchEvent: () => {} },
});

const { default: ApiClient, isDesktopManagedRestartError } = await import("../src/lib/api.ts");

const MANAGED_409_BODY = JSON.stringify({
  success: false,
  code: "desktop_managed_service",
  message: "This gateway is managed by CCR Desktop. Use the desktop service controls to restart; update the desktop app to upgrade.",
});

async function withFetch<T>(responder: () => Promise<Response>, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => responder()) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

test("restartService surfaces the 409 body code so callers can show the desktop hint", async () => {
  const client = new ApiClient("/api", "admin-mock");
  let captured: any;
  await withFetch(
    () => Promise.resolve(new Response(MANAGED_409_BODY, { status: 409 })),
    async () => {
      try {
        await client.restartService();
      } catch (error) {
        captured = error;
      }
    },
  );
  assert.ok(captured, "restartService must reject on 409");
  assert.equal(captured.status, 409);
  assert.ok(/managed by CCR Desktop/i.test(String(captured.message)));
  assert.ok(isDesktopManagedRestartError(captured), "the 409 body code must classify the error");
});

test("other restart failures stay unclassified so the generic error toast keeps working", async () => {
  const client = new ApiClient("/api", "admin-mock");
  let captured: any;
  await withFetch(
    () => Promise.resolve(new Response(JSON.stringify({ success: false, message: "spawn failed" }), { status: 500 })),
    async () => {
      try {
        await client.restartService();
      } catch (error) {
        captured = error;
      }
    },
  );
  assert.ok(captured);
  assert.equal(captured.status, 500);
  assert.equal(isDesktopManagedRestartError(captured), false);
  assert.equal(isDesktopManagedRestartError(new Error("plain")), false);
  assert.equal(isDesktopManagedRestartError(null), false);
  assert.equal(isDesktopManagedRestartError(undefined), false);
});

test("a 409 without the desktop-managed code is not classified", async () => {
  const client = new ApiClient("/api", "admin-mock");
  let captured: any;
  await withFetch(
    () => Promise.resolve(new Response(JSON.stringify({ success: false, message: "conflict" }), { status: 409 })),
    async () => {
      try {
        await client.restartService();
      } catch (error) {
        captured = error;
      }
    },
  );
  assert.ok(captured);
  assert.equal(captured.status, 409);
  assert.equal(isDesktopManagedRestartError(captured), false);
});
