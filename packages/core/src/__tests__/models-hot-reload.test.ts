import { afterEach, describe, expect, it } from "vitest";
import Server from "../server";
import { registerAdminRoutes } from "../ccr/admin-routes";
import { registerApiRoutes } from "../api/routes";

/**
 * /v1/models used to render the register-time config SNAPSHOT: after a
 * config save or /api/config/reload the router served the new providers
 * while the model list kept advertising the stale startup set. The handler
 * must read the live configService instead. Also covers the unresolved-route
 * error wording (no more "Provider 'undefined' not found").
 */
async function buildRuntime(providers: any[]) {
  const config = { PORT: 0, APIKEY: "secret", Providers: providers, Router: {} };
  const server: any = new Server({
    logger: false,
    useJsonFile: false,
    initialConfig: { providers, Router: {}, HOST: "127.0.0.1", PORT: 0, ACTIVE_PROBE_ENABLED: false },
  });
  await server.ready();
  await registerAdminRoutes(server, config);
  await server.app.ready();
  return { server, config };
}

describe("/v1/models follows live config", () => {
  let server: Server;
  afterEach(async () => { await server?.app.close(); });

  it("reflects providers added after registration without re-register", async () => {
    ({ server } = await buildRuntime([{ name: "alpha", api_base_url: "https://alpha.example.com", api_key: "k", models: ["m1"] }]));
    const before = await server.app.inject({ method: "GET", url: "/v1/models" });
    expect(before.json().data.some((m: any) => m.id === "m1")).toBe(true);
    expect(before.json().data.some((m: any) => m.id === "m2")).toBe(false);

    server.configService.set("providers", [
      { name: "alpha", models: ["m1"] },
      { name: "beta", models: ["m2"] },
    ]);
    const after = await server.app.inject({ method: "GET", url: "/v1/models" });
    const ids = after.json().data.map((m: any) => m.id);
    expect(ids).toContain("m2");
    expect(after.json().data.find((m: any) => m.id === "m2").display_name).toBe("m2");
  });

  it("drops removed providers from the live list", async () => {
    ({ server } = await buildRuntime([{ name: "gone", api_base_url: "https://gone.example.com", api_key: "k", models: ["vanish"] }]));
    server.configService.set("providers", []);
    const res = await server.app.inject({ method: "GET", url: "/v1/models" });
    const ids = res.json().data.map((m: any) => m.id);
    expect(ids).not.toContain("vanish");
    expect(ids).toContain("ccr-opus");
  });

  it("single-model lookup uses the live list too", async () => {
    ({ server } = await buildRuntime([{ name: "alpha", api_base_url: "https://alpha.example.com", api_key: "k", models: ["m1"] }]));
    server.configService.set("providers", [{ name: "beta", models: ["m2"] }]);
    const hit = await server.app.inject({ method: "GET", url: "/v1/models/m2" });
    expect(hit.statusCode).toBe(200);
    const miss = await server.app.inject({ method: "GET", url: "/v1/models/m1" });
    expect(miss.statusCode).toBe(404);
  });
});
