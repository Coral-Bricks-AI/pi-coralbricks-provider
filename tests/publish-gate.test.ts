import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { holdUnpublishedModels } from "../scripts/update-models.js";

// A key's /v1/models can list a model the public catalog does not list yet. This repository and
// the npm package are public, so such a model must not enter models.json, the README or the log.

const known = { id: "known-model", name: "Known Model" };
const catalog = [
  { slug: "public-model", deprecatedSlugs: ["public-model-old"] },
  { slug: "known-model", deprecatedSlugs: [] },
];

describe("holdUnpublishedModels", () => {
  it("adds a new model only once the public catalog lists it, by slug or deprecated slug", () => {
    const api = [{ id: "public-model" }, { id: "public-model-old" }, { id: "coralbricks/public-model" }, { id: "unlisted-model" }];
    const { models, held } = holdUnpublishedModels(api, {}, catalog);
    expect(models.map((m: { id: string }) => m.id)).toEqual(["public-model", "public-model-old", "coralbricks/public-model"]);
    expect(held).toBe(1);
  });

  it("keeps a model models.json already has, listed or not: delisting stays the API's call", () => {
    const { models, held } = holdUnpublishedModels([{ id: "known-model" }], { "known-model": known }, []);
    expect(models).toEqual([{ id: "known-model" }]);
    expect(held).toBe(0);
  });

  it("adds no new model when there is no catalog to check, and keeps the known ones", () => {
    const { models, held } = holdUnpublishedModels([{ id: "known-model" }, { id: "public-model" }], { "known-model": known }, undefined);
    expect(models).toEqual([{ id: "known-model" }]);
    expect(held).toBe(1);
  });

  it("never matches an inherited property name as a known model", () => {
    const { models, held } = holdUnpublishedModels([{ id: "toString" }, { id: "__proto__" }], {}, []);
    expect(models).toEqual([]);
    expect(held).toBe(2);
  });
});

// The script end to end, on a stubbed network: the keyed list carries one model the catalog lists
// and one it does not.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const row = (slug: string) => ({
  slug, name: slug, contextWindow: "128K", inputPerM: 1, outputPerM: 2, cacheReadPerM: 0.1, cacheWritePerM: 0,
});
const apiModel = (id: string) => ({
  id, name: id, context_length: 131072, supports_image_input: false,
  pricing: { input_per_m: 1, output_per_m: 2, cached_input_per_m: 0.1, cache_write_per_m: 0 },
});

function run({ failPublic = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coral-publish-gate-"));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, "scripts"));
  fs.copyFileSync(path.join(root, "scripts/update-models.js"), path.join(dir, "scripts/update-models.js"));
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
  for (const [name, value] of Object.entries({
    "models.json": [], "patch.json": {}, "custom-models.json": [], "deprecated-models.json": {},
  })) fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  fs.writeFileSync(path.join(dir, "README.md"), "## Available Models\n\n| Model | Input |\n|-------|-------|\n\n");
  fs.writeFileSync(path.join(dir, "preload.mjs"), `
    globalThis.fetch = async (url) => {
      if (String(url).includes('/v1/models')) return new Response(JSON.stringify({ data: ${JSON.stringify([apiModel("listed-model"), apiModel("secret-beta-model")])} }));
      if (${failPublic}) return new Response('unavailable', { status: 503 });
      return new Response(JSON.stringify({ models: ${JSON.stringify([row("listed-model")])} }));
    };`);
  const result = spawnSync(process.execPath, ["--import", "./preload.mjs", "scripts/update-models.js"], {
    cwd: dir, timeout: 5000, encoding: "utf8",
    env: { ...process.env, PI_CODING_AGENT_DIR: path.join(dir, "no-auth"), CORALBRICKS_API_KEY: "test-key" },
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const read = (name: string) => fs.readFileSync(path.join(dir, name), "utf8");
  return { log: result.stdout + result.stderr, files: ["models.json", "README.md", "deprecated-models.json", "public-pricing.json"].filter((f) => fs.existsSync(path.join(dir, f))).map(read).join("\n"), models: JSON.parse(read("models.json")) };
}

describe("update-models.js with a key", () => {
  it("writes only the catalog-listed model, and names the held one nowhere", () => {
    const { log, files, models } = run();
    expect(models.map((m: { id: string }) => m.id)).toEqual(["listed-model"]);
    expect(files).not.toContain("secret-beta-model");
    expect(log).not.toContain("secret-beta-model");
    expect(log).toContain("Held back 1 model(s)");
  });

  it("adds nothing new when the catalog cannot be read", () => {
    const { log, files, models } = run({ failPublic: true });
    expect(models).toEqual([]);
    expect(files).not.toContain("secret-beta-model");
    expect(log).not.toContain("secret-beta-model");
  });
});
