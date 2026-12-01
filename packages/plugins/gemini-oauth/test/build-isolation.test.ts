import { describe, expect, it } from "vitest";
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const coreImageModule = join(pluginRoot, "../../core/src/utils/image.ts");

describe("gemini-oauth build isolation", () => {
  it("inlines only the pure core image MIME resolver and imports no host runtime modules", async () => {
    const result = await build({
      entryPoints: [join(pluginRoot, "src/plugin.ts")],
      bundle: true,
      platform: "node",
      target: "node20",
      format: "esm",
      write: false,
      metafile: true,
      logLevel: "silent",
    });

    const coreInputs = Object.keys(result.metafile!.inputs)
      .map((path) => path.replace(/\\/g, "/"))
      .filter((path) => path.includes("/core/src/"));
    expect(coreInputs).toHaveLength(1);
    expect(coreInputs[0]).toMatch(/\/core\/src\/utils\/image\.ts$/);

    // The shared module must remain dependency-free. If it gains an import,
    // esbuild could silently pull host state into the otherwise isolated plugin.
    const imageSource = readFileSync(coreImageModule, "utf8");
    expect(imageSource).not.toMatch(/^\s*(?:import\b|export\s+.+?\s+from\b)/m);
    expect(imageSource).not.toMatch(/\brequire\s*\(/);

    const output = result.outputFiles![0].text;
    const imports = [...output.matchAll(/^import\s.+?\sfrom\s+["']([^"']+)["']/gm)]
      .map((match) => match[1]);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.every((specifier) => specifier.startsWith("node:"))).toBe(true);
  });
});
