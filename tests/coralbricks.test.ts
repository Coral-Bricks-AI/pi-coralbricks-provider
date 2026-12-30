import { describe, expect, it } from "vitest";
import {
  activeDeprecatedModels,
  applyPatch,
  buildModels,
  mergeWithEmbedded,
  parseContextWindow,
  transformApiModel,
  withDeprecated,
} from "../index";
import modelsData from "../models.json" with { type: "json" };
import customModelsData from "../custom-models.json" with { type: "json" };
import patchData from "../patch.json" with { type: "json" };
import deprecatedData from "../deprecated-models.json" with { type: "json" };

const DEPRECATED_TTL_MS = 14 * 24 * 60 * 60 * 1000;

// A Coral /v1/models row shaped as the gateway returns it (2026-09-22, less the
// rolling speed/latency/cache-hit stats, which the transform ignores).
const v1DeepSeekRow = {
  id: "deepseek-v4.1-flash-fast-fp4",
  object: "model",
  owned_by: "coralbricks",
  context_length: 1048576,
  created: 1789000000,
  // Since 2026-10-08: fixed prices, cache_write_per_m is the cache write ON TOP of input.
  pricing: { cache_write_per_m: 0.08, cached_input_per_m: 0, input_per_m: 0.01, output_per_m: 1.2 },
  supports_chat: true,
  supports_image_input: true,
  supports_tools: true,
};

// Coral retired GLM 5.3 (glm-5.3-fast) on 2026-10-19, so it is no longer in
// models.json or patch.json. Its last curated definition keeps the zai family
// (thinking: {type}) covered.
const glm53Fixture = {
  id: "glm-5.3-fast",
  name: "GLM 5.3",
  reasoning: true,
  input: ["text"],
  cost: { input: 1.12, output: 4.4, cacheRead: 0, cacheWrite: 1.68 },
  contextWindow: 1048576,
  maxTokens: 131072,
  thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
  compat: {
    supportsDeveloperRole: false,
    supportsStore: false,
    maxTokensField: "max_tokens",
    supportsReasoningEffort: true,
    thinkingFormat: "zai",
  },
};

describe("transformApiModel (/v1/models rows)", () => {
  it("maps pricing, context, and image support", () => {
    const m = transformApiModel(v1DeepSeekRow)!;
    expect(m.id).toBe("deepseek-v4.1-flash-fast-fp4");
    expect(m.input).toEqual(["text", "image"]);
    expect(m.cost).toEqual({ input: 0.01, output: 1.2, cacheRead: 0, cacheWrite: 0.09 });
    expect(m.contextWindow).toBe(1048576);
    expect(m.compat?.supportsStore).toBe(false);
    expect(m.compat?.supportsDeveloperRole).toBe(false);
    expect(m.compat?.maxTokensField).toBe("max_tokens");
  });

  it("keeps Coral's free cached reads at cacheRead: 0", () => {
    const m = transformApiModel(v1DeepSeekRow)!;
    expect(m.cost.cacheRead).toBe(0);
  });

  it("prices a written token at input + cache_write_per_m, and 0 when a row omits it", () => {
    expect(transformApiModel(v1DeepSeekRow)!.cost.cacheWrite).toBe(0.09);
    const glm = { ...v1DeepSeekRow, id: "glm-5.3-fast",
      pricing: { cache_write_per_m: 0.56, cached_input_per_m: 0, input_per_m: 1.12, output_per_m: 4.4 } };
    expect(transformApiModel(glm)!.cost.cacheWrite).toBe(1.68);
    const { cache_write_per_m: _omitted, ...pricing } = v1DeepSeekRow.pricing;
    expect(transformApiModel({ ...v1DeepSeekRow, pricing })!.cost.cacheWrite).toBe(0);
  });

  it("defaults new models to text-only and falls back for maxTokens", () => {
    const text = transformApiModel({ id: "some-text-model", context_length: 131072, pricing: {} })!;
    expect(text.input).toEqual(["text"]);
    expect(text.maxTokens).toBe(32768);

    const unknown = transformApiModel({ id: "some-new-model", pricing: {} })!;
    expect(unknown.maxTokens).toBe(32768);
    expect(unknown.contextWindow).toBe(131072);
  });

  it("keeps the cache-optimized price list an enabled organization's key is shown", () => {
    // A Standard organization enabled for Cache-optimized (coralbricks-api contracts/SCHEMA.md).
    const glm = { ...v1DeepSeekRow, id: "glm-5.3-fast",
      pricing: { cache_write_per_m: 0, cached_input_per_m: 0.25, input_per_m: 1.25, output_per_m: 4.4 },
      pricing_plans: {
        standard: { cache_write_per_m: 0, cached_input_per_m: 0.25, input_per_m: 1.25, output_per_m: 4.4 },
        cache_optimized: { cache_write_per_m: 0.56, cached_input_per_m: 0, input_per_m: 1.12, output_per_m: 4.4, header: "X-Coral-Pricing: cache-optimized" },
      } };
    const m = transformApiModel(glm)!;
    expect(m.cost).toEqual({ input: 1.25, output: 4.4, cacheRead: 0.25, cacheWrite: 1.25 });
    expect(m.cacheOptimizedCost).toEqual({ input: 1.12, output: 4.4, cacheRead: 0, cacheWrite: 1.68 });
    expect(transformApiModel({ ...v1DeepSeekRow, pricing_plans: null })!.cacheOptimizedCost).toBeUndefined();
    expect(transformApiModel(v1DeepSeekRow)!.cacheOptimizedCost).toBeUndefined();
  });

  it("reads the string price fields Coral's contract names as well", () => {
    // contracts/SCHEMA.md: /v1/models prices as written ("1.25"), the shape the
    // unauthenticated rows carry (2026-10-19).
    const standard = { id: "glm-5.3-fast", context_length: 1048576,
      pricing: { currency: "USD", unit: "per_1m_tokens", input: "1.25", output: "4.40", cached_input: "0.25", cache_write: "0.00", minimum_request: "0" },
      pricing_plans: { cache_optimized: { input: "1.12", output: "4.40", cached_input: "0.00", cache_write: "0.56", header: "X-Coral-Pricing: cache-optimized" } } };
    const m = transformApiModel(standard)!;
    expect(m.cost).toEqual({ input: 1.25, output: 4.4, cacheRead: 0.25, cacheWrite: 1.25 });
    expect(m.cacheOptimizedCost).toEqual({ input: 1.12, output: 4.4, cacheRead: 0, cacheWrite: 1.68 });
    expect(transformApiModel({ id: "x", pricing: { input: "", output: "n/a" } })!.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("prices a Standard organization's written tokens at input, with no patch.json override", () => {
    const live = transformApiModel({ id: "glm-5.3-fast", context_length: 1048576,
      pricing: { cache_write_per_m: 0, cached_input_per_m: 0.25, input_per_m: 1.25, output_per_m: 4.4 } })!;
    const glm = buildModels(mergeWithEmbedded([live], modelsData as any), [], patchData as any).find((m) => m.id === "glm-5.3-fast")!;
    expect(glm.cost).toEqual({ input: 1.25, output: 4.4, cacheRead: 0.25, cacheWrite: 1.25 });
  });

  it("reads thinking levels from the row, and hides off for a model that always reasons", () => {
    const row = { ...v1DeepSeekRow, supports_reasoning: true };
    const optional = transformApiModel({ ...row,
      reasoning: { default_effort: "low", disable: { reasoning_effort: "none" }, mandatory: false, supported_efforts: ["low", "high", "max"] } })!;
    expect(optional.reasoning).toBe(true);
    expect(optional.thinkingLevelMap).toEqual({ off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" });
    expect(optional.compat).toEqual({ supportsStore: false, supportsDeveloperRole: false, maxTokensField: "max_tokens", supportsReasoningEffort: true, thinkingFormat: "openai" });

    const always = transformApiModel({ ...row,
      reasoning: { default_effort: "max", disable: null, mandatory: true, supported_efforts: ["low", "high", "max"] } })!;
    expect(always.thinkingLevelMap).toMatchObject({ off: null, low: "low", high: "high", max: "max" });
  });

  it("registers no thinking for a row that has none or does not say", () => {
    for (const extra of [{}, { supports_reasoning: false, reasoning: null }, { supports_reasoning: true }, { supports_reasoning: true, reasoning: { supported_efforts: [] } }]) {
      const m = transformApiModel({ ...v1DeepSeekRow, ...extra })!;
      expect(m.reasoning).toBe(false);
      expect(m.thinkingLevelMap).toBeUndefined();
      expect(m.compat?.thinkingFormat).toBeUndefined();
    }
  });

  it("skips rows that are not chat models", () => {
    expect(transformApiModel({ ...v1DeepSeekRow, id: "some-tts", supports_chat: false })).toBeNull();
  });

  it("returns null for rows without an id", () => {
    expect(transformApiModel(null)).toBeNull();
    expect(transformApiModel({})).toBeNull();
  });
});

describe("parseContextWindow", () => {
  it("handles M/K strings, numerics, and garbage", () => {
    expect(parseContextWindow("1M")).toBe(1048576);
    expect(parseContextWindow("128K")).toBe(131072);
    expect(parseContextWindow("1048576")).toBe(1048576);
    expect(parseContextWindow(262144)).toBe(262144);
    expect(parseContextWindow("bogus")).toBe(131072);
  });
});

describe("applyPatch", () => {
  // applyPatch's merge/strip behavior needs curated zai input.
  const base = glm53Fixture as any;
  expect(base.reasoning).toBe(true);
  expect(base.compat?.thinkingFormat).toBe("zai");

  it("merges cost fields selectively", () => {
    const patched = applyPatch(base, { cost: { output: 5 } });
    expect(patched.cost.output).toBe(5);
    expect(patched.cost.input).toBe(base.cost.input);
    expect(patched.cost.cacheRead).toBe(0);
  });

  it("merges compat without dropping existing keys", () => {
    const patched = applyPatch(base, { compat: { supportsStrictMode: false } });
    expect(patched.compat?.thinkingFormat).toBe("zai");
    expect(patched.compat?.supportsStrictMode).toBe(false);
  });

  it("strips thinking config when reasoning is turned off", () => {
    const patched = applyPatch(base, { reasoning: false });
    expect(patched.reasoning).toBe(false);
    expect(patched.compat?.thinkingFormat).toBeUndefined();
    expect(patched.thinkingLevelMap).toBeUndefined();
  });
});

describe("buildModels pipeline", () => {
  it("applies patch.json on top of base models", () => {
    const patch = { "deepseek-v4.1-flash-fast": { name: "DeepSeek V4.1 Flash (patched)" } };
    const models = buildModels(modelsData as any, [], patch);
    const deepseek = models.find((m) => m.id === "deepseek-v4.1-flash-fast");
    expect(deepseek?.name).toBe("DeepSeek V4.1 Flash (patched)");
  });

  it("ignores patch entries for unknown ids", () => {
    const models = buildModels(modelsData as any, [], { "no-such-model": { name: "x" } });
    expect(models.find((m) => m.id === "x")).toBeUndefined();
    expect(models.length).toBe(withDeprecated(modelsData as any).length);
  });

  it("adds custom models and applies their patches", () => {
    const custom = [{ ...modelsData[0], id: "router-model" }];
    const patch = { "router-model": { reasoning: false } };
    const models = buildModels(modelsData as any, custom as any, patch);
    const router = models.find((m) => m.id === "router-model");
    expect(router).toBeDefined();
    expect(router?.reasoning).toBe(false);
    expect(router?.compat?.thinkingFormat).toBeUndefined();
  });
});

describe("mergeWithEmbedded (live vs curated)", () => {
  it("keeps curated compat/thinking over live rows while live cost wins", () => {
    const live = transformApiModel({
      ...v1DeepSeekRow,
      id: "deepseek-v4.1-flash-fast",
      supports_image_input: false,
      pricing: { cache_write_per_m: 2, cached_input_per_m: 0, input_per_m: 5, output_per_m: 20 },
    })!;
    // Curated reasoning/compat lives in patch.json, applied after the merge by
    // buildModels; mergeWithEmbedded only proves the embedded curation wins here.
    const merged = mergeWithEmbedded([live], modelsData as any);
    const deepseek = merged.find((m) => m.id === "deepseek-v4.1-flash-fast")!;
    // cache_write_per_m (2) is on top of input (5): a written token costs 7. The live
    // row reports no cached-input rate (0), so the embedded one is kept.
    const embeddedFast = (modelsData as any[]).find((m) => m.id === "deepseek-v4.1-flash-fast");
    expect(deepseek.cost).toEqual({ input: 5, output: 20, cacheRead: embeddedFast.cost.cacheRead, cacheWrite: 7 });
    expect(deepseek.input).toEqual(["text", "image"]);
  });

  it("takes thinking levels from the live row over an embedded model that has none", () => {
    // A model released after this package: embedded without thinking, no patch.json entry.
    const embedded = { ...transformApiModel({ ...v1DeepSeekRow, id: "new-model" })!, name: "Curated Name" };
    const live = transformApiModel({ ...v1DeepSeekRow, id: "new-model", supports_reasoning: true,
      reasoning: { disable: null, mandatory: true, supported_efforts: ["high"] } })!;
    const [merged] = buildModels(mergeWithEmbedded([live], [embedded]), [], {});
    expect(merged.name).toBe("Curated Name");
    expect(merged.reasoning).toBe(true);
    expect(merged.thinkingLevelMap).toMatchObject({ off: null, low: null, high: "high", max: null });
    expect(merged.compat).toMatchObject({ supportsStore: false, supportsReasoningEffort: true, thinkingFormat: "openai" });
    // A live row that says nothing keeps the embedded levels.
    const { thinkingStated: _stated, ...bundled } = live;
    const silent = transformApiModel({ ...v1DeepSeekRow, id: "new-model" })!;
    expect(mergeWithEmbedded([silent], [bundled])[0].thinkingLevelMap).toEqual(live.thinkingLevelMap);
    // A live row that says the model does not reason clears them.
    const off = transformApiModel({ ...v1DeepSeekRow, id: "new-model", supports_reasoning: false, reasoning: null })!;
    const [cleared] = mergeWithEmbedded([off], [bundled]);
    expect(cleared.reasoning).toBe(false);
    expect(cleared.thinkingLevelMap).toBeUndefined();
    expect(cleared.compat?.thinkingFormat).toBeUndefined();
    expect(cleared.compat?.supportsReasoningEffort).toBeUndefined();
    expect(cleared.compat?.supportsStore).toBe(false);
    expect("thinkingStated" in merged || "thinkingStated" in cleared).toBe(false);
  });

  it("keeps the curated cache-write rate when a live row omits cache_write_per_m", () => {
    const { cache_write_per_m: _omitted, ...pricing } = v1DeepSeekRow.pricing;
    const live = transformApiModel({ ...v1DeepSeekRow, id: "deepseek-v4.1-flash-fast", pricing: { ...pricing, input_per_m: 0.01, output_per_m: 1.2 } })!;
    expect(live.cost.cacheWrite).toBe(0);
    // The embedded row (models.json, synced from /v1/models) supplies it.
    const merged = buildModels(mergeWithEmbedded([live], modelsData as any), [], patchData as any);
    const embeddedFast = (modelsData as any[]).find((m) => m.id === "deepseek-v4.1-flash-fast");
    expect(embeddedFast.cost.cacheWrite).toBeGreaterThan(0);
    expect(merged.find((m) => m.id === "deepseek-v4.1-flash-fast")!.cost.cacheWrite).toBe(embeddedFast.cost.cacheWrite);
  });

  it("appends embedded-only models (delisted from live)", () => {
    const live = [transformApiModel({ id: "brand-new-model", pricing: { input_per_m: 1, output_per_m: 2 } })!];
    const merged = mergeWithEmbedded(live, modelsData as any);
    expect(merged.some((m) => m.id === "deepseek-v4.1-flash-fast")).toBe(true);
    expect(merged.some((m) => m.id === "brand-new-model")).toBe(true);
  });
});

describe("deprecated model grace period", () => {
  it("keeps recently deprecated models and evicts stale ones", () => {
    const fresh = Date.now() - 1000;
    const ancient = Date.now() - DEPRECATED_TTL_MS - 1000;
    const iso = (t: number) => new Date(t).toISOString();
    const active = activeDeprecatedModels({
      "gone-model": { ...(modelsData[0] as any), id: "gone-model", deprecatedAt: iso(fresh) },
      "old-model": { ...(modelsData[0] as any), id: "old-model", deprecatedAt: iso(ancient) },
    });
    expect(active.map((m) => m.id)).toEqual(["gone-model"]);
    expect(active[0].deprecatedAt).toBeUndefined();
  });

  it("withDeprecated appends only missing deprecated models", () => {
    const base = [{ ...modelsData[0], id: "live-model" }];
    const extras = activeDeprecatedModels();
    const result = withDeprecated(base as any);
    expect(result.map((m) => m.id)).toEqual([...base.map((m) => m.id), ...extras.map((m) => m.id)]);

    const existing = [...base, ...extras];
    expect(withDeprecated(existing as any)).toHaveLength(existing.length);
  });
});

describe("embedded model catalog invariants", () => {
  const models = modelsData as any[];
  const deprecatedModels = Object.values(deprecatedData) as any[];
  const catalog = [...models, ...deprecatedModels];

  it("separates current and recently removed Coral models", () => {
    // The live catalog changes independently of this separation contract.
    expect(models.length).toBeGreaterThan(0);
    expect(new Set(models.map((m) => m.id)).size).toBe(models.length);
    expect(models.every((m) => m.deprecatedAt === undefined)).toBe(true);
    // Deprecated entries live only for the updater's 14-day grace window
    // (evicted once now - deprecatedAt exceeds DEPRECATED_TTL_MS), so assert
    // the separation contract rather than a pinned id.
    expect(deprecatedModels.filter((m) => models.some((active) => active.id === m.id))).toEqual([]);
    expect(new Set(deprecatedModels.map((m) => m.id)).size).toBe(deprecatedModels.length);
    for (const m of deprecatedModels) {
      expect(Number.isNaN(Date.parse(m.deprecatedAt ?? ""))).toBe(false);
    }
  });

  it("offers every model models.json carries, and only those", () => {
    // models.json is synced from Coral daily, so no id list is pinned here: a model
    // Coral adds or retires must not fail the release that carries it.
    const effective = buildModels(models as any, customModelsData as any, patchData as any);
    const hidden = Object.entries(patchData as Record<string, any>).filter(([, entry]) => entry.hidden).map(([id]) => id);
    const expected = [...models, ...deprecatedModels].map((m) => m.id).filter((id) => !hidden.includes(id));
    expect(effective.map((m) => m.id).sort()).toEqual(expected.sort());
    expect(effective.every((m) => (m as { hidden?: boolean }).hidden === undefined)).toBe(true);
  });

  it("maps GLM 5.4 thinking levels, with no off", () => {
    const byId = Object.fromEntries(buildModels(models as any, [], patchData as any).map((m) => [m.id, m]));
    for (const id of ["glm-5.4-value", "glm-5.4-abliterated-value"]) {
      if (!byId[id]) continue; // Coral no longer serves it
      expect(byId[id].reasoning).toBe(true);
      expect(byId[id].thinkingLevelMap).toEqual({ off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" });
      expect(byId[id].compat).toMatchObject({ supportsReasoningEffort: true, thinkingFormat: "openai" });
    }
  });

  it("gives every DeepSeek slug the reasoning settings its legacy -fp4 id carried", () => {
    // The -fp4 ids were the curated originals (models.json + patch.json at
    // 4ce2b3d). When Coral served the -fast slugs instead, the new API rows
    // arrived with no reasoning at all, so the curation had to be re-keyed —
    // this pins the settings each DeepSeek slug must keep.
    const legacy = {
      "deepseek-v4.1-flash-fast": {
        reasoning: true,
        input: ["text", "image"],
        maxTokens: 32768,
        thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
        compat: { supportsReasoningEffort: true, thinkingFormat: "openai" },
      },
      "deepseek-v4.1-flash": {
        reasoning: true,
        input: ["text", "image"],
        maxTokens: 32768,
        thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
        compat: { supportsReasoningEffort: true, thinkingFormat: "openai" },
      },
    } as const;
    const effective = buildModels(models as any, [], patchData as any);
    for (const [id, expected] of Object.entries(legacy)) {
      const model = effective.find((m) => m.id === id);
      expect(model).toBeDefined();
      expect(model!.reasoning).toBe(expected.reasoning);
      expect(model!.input).toEqual(expected.input);
      expect(model!.maxTokens).toBe(expected.maxTokens);
      expect(model!.thinkingLevelMap).toEqual(expected.thinkingLevelMap);
      expect(model!.cost.cacheWrite).toBeGreaterThanOrEqual(model!.cost.input);
      expect(model!.compat).toMatchObject({
        ...expected.compat,
        supportsStore: false,
        supportsDeveloperRole: false,
        maxTokensField: "max_tokens",
      });
    }
  });

  it("has well-formed costs with a cache-read price and a cache-write rate", () => {
    // models.json carries whatever Coral's /v1/models reports for the syncing
    // key, so assert the shape of a rate rather than its cents: a repricing must
    // not fail the release. Written tokens bill at least the input rate.
    for (const m of models) {
      for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
        expect(typeof m.cost[key]).toBe("number");
        expect(m.cost[key]).toBeGreaterThanOrEqual(0);
      }
      expect(m.cost.input).toBeGreaterThan(0);
      expect(m.cost.output).toBeGreaterThan(0);
      expect(m.cost.cacheWrite).toBeGreaterThanOrEqual(m.cost.input);
      expect(m.contextWindow).toBeGreaterThanOrEqual(131072);
      expect(m.maxTokens).toBeGreaterThan(0);
    }
    // Coral bills uncached prompt tokens as cache writes; /v1/models reports the
    // rate (cache_write_per_m) since 2026-10-08, and models.json carries it.
    const effective = buildModels(models as any, [], patchData as any);
    for (const m of effective) {
      expect(m.cost.cacheWrite).toBeGreaterThan(0);
    }
  });

  it("keeps a delisted model's last-known pricing through its grace window", () => {
    // Live rates belong to Coral's API and the README (public list); only the
    // frozen row of a delisted model is ours to pin.
    const byId = Object.fromEntries(
      buildModels(catalog as any, [], patchData as any).map((m) => [m.id, m]),
    );
    const glm52 = byId["glm-5.2-fp4"];
    if (glm52) expect(glm52.cost).toMatchObject({ input: 1.12, output: 4.4 });
  });

  it("gives every reasoning model its thinking config after patch.json", () => {
    const effective = buildModels(modelsData as any, customModelsData as any, patchData as any);
    for (const m of effective) {
      if (m.reasoning) {
        expect(m.thinkingLevelMap).toBeDefined();
        expect(Object.values(m.thinkingLevelMap!).some((level) => level !== null && level !== "none")).toBe(true);
        expect(m.compat?.thinkingFormat).toBeDefined();
      }
      expect(m.compat?.supportsStore).toBe(false);
      expect(m.compat?.supportsDeveloperRole).toBe(false);
    }
  });

  it("maps thinking levels per upstream model family", () => {
    // GLM 5.2 and 5.3 are retired, so inject their last-known definitions to
    // keep the family mapping covered permanently.
    const glm52Fixture = {
      id: "glm-5.2-fp4",
      name: "GLM 5.2 FP4",
      reasoning: true,
      input: ["text"],
      cost: { input: 1.12, output: 4.4, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1048576,
      maxTokens: 131072,
      thinkingLevelMap: { off: "none", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: "max" },
      compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsReasoningEffort: true,
        maxTokensField: "max_tokens",
        thinkingFormat: "zai",
      },
    };
    const effective = buildModels([...modelsData, glm52Fixture, glm53Fixture] as any, customModelsData as any, patchData as any);
    const byId = Object.fromEntries(effective.map((m) => [m.id, m]));
    // GLM 5.2: zai format, off→disabled + high/max efforts
    expect(byId["glm-5.2-fp4"].compat?.thinkingFormat).toBe("zai");
    expect(byId["glm-5.2-fp4"].thinkingLevelMap).toMatchObject({ off: "none", high: "high", max: "max" });
    // GLM 5.3 adds a low effort
    expect(byId["glm-5.3-fast"].thinkingLevelMap).toMatchObject({ off: "none", low: "low", high: "high", max: "max" });
    expect(byId["glm-5.3-fast"].maxTokens).toBe(131072);
    // DeepSeek V4.1 Flash: openai reasoning_effort; reasoning is opt-in, so off sends none
    expect(byId["deepseek-v4.1-flash-fast"].compat?.thinkingFormat).toBe("openai");
    expect(byId["deepseek-v4.1-flash-fast"].compat?.supportsReasoningEffort).toBe(true);
    expect(byId["deepseek-v4.1-flash-fast"].thinkingLevelMap).toMatchObject({ off: "none", low: "low", medium: null, high: "high", max: "max" });
  });

  it("flags vision from the live API flag, with patch.json restoring the -fast rows' image input", () => {
    // The -fast API rows omit supports_image_input, so patch.json supplies it.
    const byId = Object.fromEntries(buildModels(models as any, [], patchData as any).map((m) => [m.id, m]));
    expect(byId["deepseek-v4.1-flash-fast"].input).toContain("image");
  });
});

