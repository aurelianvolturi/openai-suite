import fs from "node:fs";
import path from "node:path";
import { MODEL_ALIASES, PRICING_CONFIG_PATH } from "./constants.mjs";

function tokens(input_per_1m, cached_input_per_1m, cache_write_per_1m, output_per_1m) {
  return { input_per_1m, cached_input_per_1m, cache_write_per_1m, output_per_1m };
}

// USD at Standard, short-context rates with 30-minute cache writes, updated 2026-12-22.
// https://developers.openai.com/api/docs/pricing
// Images use text prompt rates and image output rates. When output tokens are
// absent, use the guide's 1024x1024 estimates, assuming medium for auto.
// https://developers.openai.com/api/docs/guides/image-generation#calculating-costs
const image26 = {
  ...tokens(5, 1.25, 0, 30),
  image_per_unit: { auto: 0.04347, low: 0.02472, medium: 0.04347, high: 0.05268, xhigh: 0.09366, max: 0.21072 }
};

export const DEFAULT_TIER_MULTIPLIERS = Object.freeze({
  default: 1,
  standard: 1,
  auto: 1,
  api: 1,
  fast: 2,
  priority: 2,
  ultrafast: 2,
  flex: 0.5
});

export const DEFAULT_MODEL_PRICING = Object.freeze({
  "gpt-6.3-astra": {
    ...tokens(8, 0.4, 10, 40),
    long_context: Object.freeze({ threshold_input_tokens: 272_000, ...tokens(16, 0.8, 20, 60) })
  },
  "gpt-6.2-astra": tokens(8, 0.4, 10, 40),
  "gpt-6.2-sol": tokens(2, 0.1, 2.5, 10),
  "gpt-6.1-terra": tokens(1, 0.05, 1.25, 5),
  "gpt-6-luna": tokens(0.1, 0.01, 0.125, 0.5),
  "gpt-5.6-luna": tokens(0.2, 0.02, 0.25, 1.2),
  "gpt-5.4": tokens(2.5, 0.25, 0, 15),
  "gpt-5.4-mini": tokens(0.75, 0.075, 0, 4.5),
  "gpt-5.4-nano": tokens(0.2, 0.02, 0, 1.25),
  "gpt-5.2": tokens(1.75, 0.175, 0, 14),
  "gpt-4.1": tokens(2, 0.5, 0, 8),
  "gpt-4o": tokens(2.5, 1.25, 0, 10),
  "o3": tokens(2, 0.5, 0, 8),
  "o4-mini": tokens(1.1, 0.275, 0, 4.4),
  "gpt-image-2.6-sunburst": image26,
  "gpt-image-2.6-flare": image26,
  "gpt-image-2.5-sunburst": image26,
  "gpt-image-2.5-flare": image26,
  "gpt-image-2": image26,
  "gpt-image-1": {
    ...tokens(5, 1.25, 0, 40),
    image_per_unit: { auto: 0.042, low: 0.011, medium: 0.042, high: 0.167 }
  },
  "gpt-realtime-2.1-mini": {
    ...tokens(0.6, 0.06, 0, 2.4),
    audio_input_per_1m: 10,
    cached_audio_input_per_1m: 0.3,
    audio_output_per_1m: 20
  },
  "gpt-audio-mini": {
    ...tokens(0.6, 0.06, 0, 2.4),
    audio_input_per_1m: 10,
    cached_audio_input_per_1m: 0.3,
    audio_output_per_1m: 20
  },
  "gpt-audio-1.5": {
    ...tokens(2.5, 0.25, 0, 10),
    audio_input_per_1m: 40,
    cached_audio_input_per_1m: 2.5,
    audio_output_per_1m: 80
  },
  "gpt-transcribe": { audio_per_min: 0.0045 },
  "gpt-4o-transcribe": { ...tokens(2.5, 2.5, 0, 10), audio_per_min: 0.006 },
  "whisper-1": { audio_per_min: 0.006 },
  // Character-only Mini TTS estimate assumes 900 spoken characters/minute.
  "gpt-4o-mini-tts": { ...tokens(0.6, 0.6, 0, 12), audio_per_min: 0.015, tts_per_1m_chars: 0.015 * 1e6 / 900 },
  "tts-1": { tts_per_1m_chars: 15 },
  "tts-1-hd": { tts_per_1m_chars: 30 }
});

for (const price of Object.values(DEFAULT_MODEL_PRICING)) {
  if (price.image_per_unit) Object.freeze(price.image_per_unit);
  Object.freeze(price);
}

const numericRates = [
  "input_per_1m", "cached_input_per_1m", "cache_write_per_1m", "output_per_1m",
  "audio_input_per_1m", "cached_audio_input_per_1m", "audio_output_per_1m",
  "audio_per_min", "tts_per_1m_chars"
];
const validTierKeys = new Set(["default", "standard", "auto", "api", "fast", "priority", "ultrafast", "flex"]);
let cached;

function isMap(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function number(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, Number.MAX_SAFE_INTEGER) : undefined;
}

function extractOverrideRates(values, base) {
  const rates = {};
  const overriddenFields = new Set(base?.overridden_fields || []);
  for (const field of numericRates) {
    const rate = number(values[field]);
    if (rate !== undefined) {
      rates[field] = rate;
      overriddenFields.add(field);
    }
  }
  if (isMap(values.image_per_unit)) {
    const units = { ...base?.image_per_unit };
    for (const quality of ["auto", "low", "medium", "high", "xhigh", "max"]) {
      const rate = number(values.image_per_unit[quality]);
      if (rate !== undefined) units[quality] = rate;
    }
    if (Object.keys(units).length) {
      rates.image_per_unit = Object.freeze(units);
      overriddenFields.add("image_per_unit");
    }
  }
  if (values.long_context === null) {
    rates.long_context = null;
    overriddenFields.add("long_context");
  } else if (isMap(values.long_context)) {
    const lc = { ...base?.long_context };
    const threshold = number(values.long_context.threshold_input_tokens);
    if (threshold !== undefined && threshold > 0) lc.threshold_input_tokens = threshold;
    for (const field of numericRates) {
      const rate = number(values.long_context[field]);
      if (rate !== undefined) lc[field] = rate;
    }
    if (lc.threshold_input_tokens > 0) {
      rates.long_context = Object.freeze(lc);
      overriddenFields.add("long_context");
    }
  }
  if (Object.keys(rates).length) {
    rates.overridden_fields = Object.freeze([...overriddenFields]);
  }
  return rates;
}

function applyOverrides(table, tierMultipliers, overriddenTiers, raw, source) {
  if (!raw) return;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (isMap(parsed?.tier_multipliers)) {
    for (const [rawTier, rawMult] of Object.entries(parsed.tier_multipliers)) {
      const tier = rawTier.trim().toLowerCase();
      const mult = number(rawMult);
      if (validTierKeys.has(tier) && mult !== undefined && mult > 0) {
        tierMultipliers[tier] = mult;
        overriddenTiers.add(tier);
      }
    }
  }
  const models = parsed?.models ?? parsed;
  if (!isMap(models)) return;
  const entries = [];
  for (const [key, values] of Object.entries(models)) {
    const model = key.trim().toLowerCase();
    if (model === "tier_multipliers" || !isMap(values) || !/^[a-z0-9][a-z0-9._:/-]*$/.test(model)) continue;
    const isAlias = MODEL_ALIASES.has(model);
    const target = isAlias ? MODEL_ALIASES.get(model) : model;
    entries.push({ target, values, isAlias });
  }
  // Store overrides solely under canonical slugs; apply aliases first so an
  // explicit canonical slug in the same source always wins regardless of key order.
  entries.sort((a, b) => Number(b.isAlias) - Number(a.isAlias));
  for (const { target, values } of entries) {
    const base = table[target];
    const rates = extractOverrideRates(values, base);
    if (!Object.keys(rates).length) continue;
    table[target] = Object.freeze({ ...base, ...rates, pricing_source: source });
  }
}

function loadPricingBundle() {
  const env = process.env.OPENAI_SUITE_PRICING_JSON || "";
  let fileKey = null;
  try {
    const stat = fs.lstatSync(PRICING_CONFIG_PATH, { throwIfNoEntry: false });
    if (stat?.isFile()) {
      const dir = fs.lstatSync(path.dirname(PRICING_CONFIG_PATH));
      if (dir.isDirectory() && (!process.getuid || dir.uid === process.getuid())) {
        fileKey = [stat.ino, stat.ctimeMs, stat.mtimeMs, stat.size].join("/");
      }
    }
  } catch {
    // Permission errors in the optional config directory use built-in pricing.
  }
  if (cached && cached.fileKey === fileKey && cached.env === env) return cached;
  const table = Object.assign(Object.create(null), DEFAULT_MODEL_PRICING);
  const tierMultipliers = Object.assign(Object.create(null), DEFAULT_TIER_MULTIPLIERS);
  const overriddenTiers = new Set();
  if (fileKey !== null) {
    try {
      applyOverrides(table, tierMultipliers, overriddenTiers, fs.readFileSync(PRICING_CONFIG_PATH, "utf8"), "pricing.json");
    } catch {
      // The optional file can disappear or be unreadable.
    }
  }
  applyOverrides(table, tierMultipliers, overriddenTiers, env, "OPENAI_SUITE_PRICING_JSON");
  cached = {
    fileKey,
    env,
    table: Object.freeze(table),
    tierMultipliers: Object.freeze(tierMultipliers),
    overriddenTiers
  };
  return cached;
}

export function loadPricingTable() {
  return loadPricingBundle().table;
}

function resolveCanonicalSlug(table, candidate) {
  const canonical = MODEL_ALIASES.get(candidate) ?? candidate;
  if (Object.hasOwn(table, canonical)) return canonical;
  return Object.hasOwn(table, candidate) ? candidate : null;
}

function matchModelInfo(table, model) {
  if (typeof model !== "string") return { matched_model: null, match_kind: "none" };
  const slug = model.trim().toLowerCase();
  if (!slug) return { matched_model: null, match_kind: "none" };
  const exact = resolveCanonicalSlug(table, slug);
  if (exact) return { matched_model: exact, match_kind: "exact" };
  const base = slug.replace(/-\d{4}-\d{2}-\d{2}$/, "");
  const dated = resolveCanonicalSlug(table, base);
  if (dated) return { matched_model: dated, match_kind: "exact" };
  const family = /(?:^|-)(astra|sol|terra|luna)(?:-|$)/.exec(base)?.[1];
  if (family) {
    const resolved = resolveCanonicalSlug(table, family);
    if (resolved) return { matched_model: resolved, match_kind: "family_fallback" };
  }
  return { matched_model: null, match_kind: "none" };
}

function resolveTierMultiplier(rawTier, tierMultipliers, overriddenTiers) {
  const raw = typeof rawTier === "string" ? rawTier.trim().toLowerCase() : "";
  const tier = raw || "default";
  if (tier === "ultra-fast" || tier === "ultrafast") {
    const overridden = overriddenTiers.has("ultrafast");
    return { multiplier: tierMultipliers.ultrafast ?? 2, tier: "ultrafast", overridden, approximate: !overridden };
  }
  if (tier === "priority" || tier === "fast") {
    if (overriddenTiers.has(tier)) {
      return { multiplier: tierMultipliers[tier], tier, overridden: true, approximate: false };
    }
    const alt = tier === "priority" ? "fast" : "priority";
    if (overriddenTiers.has(alt)) {
      return { multiplier: tierMultipliers[alt], tier, overridden: true, approximate: false };
    }
    return { multiplier: tierMultipliers[tier] ?? 2, tier, overridden: false, approximate: false };
  }
  if (validTierKeys.has(tier)) {
    const overridden = overriddenTiers.has(tier);
    return { multiplier: tierMultipliers[tier] ?? 1, tier, overridden, approximate: false };
  }
  return { multiplier: 1, tier, overridden: false, approximate: true };
}

function effectiveLongContextRate(baseRate, input, singleCall) {
  if (!singleCall || !baseRate.long_context || input <= baseRate.long_context.threshold_input_tokens) {
    return baseRate;
  }
  const overridden = new Set(baseRate.overridden_fields || []);
  if (overridden.has("long_context")) {
    return { ...baseRate, ...baseRate.long_context };
  }
  // Retain built-in long-context rates for fields not explicitly overridden on the base model.
  const merged = { ...baseRate };
  for (const field of numericRates) {
    if (baseRate.long_context[field] !== undefined && !overridden.has(field)) {
      merged[field] = baseRate.long_context[field];
    }
  }
  return merged;
}

export function estimateTokenCostUsd(params = {}) {
  const p = params ?? {};
  const { table, tierMultipliers, overriddenTiers } = loadPricingBundle();
  const { matched_model, match_kind } = matchModelInfo(table, p.model);
  const baseRate = matched_model === null ? {} : table[matched_model];
  const input = number(p.input_tokens) ?? 0;
  const rate = effectiveLongContextRate(baseRate, input, Boolean(p.single_call));
  const ambiguousLongContext = Boolean(
    !p.single_call &&
    baseRate.long_context &&
    input > baseRate.long_context.threshold_input_tokens
  );
  const cachedInput = number(p.cached_input_tokens) ?? 0;
  const writes = number(p.cache_write_input_tokens) ?? 0;
  // Reasoning is included in output_tokens. Use it as a lower bound for partial telemetry.
  const output = Math.max(number(p.output_tokens) ?? 0, number(p.reasoning_output_tokens) ?? 0);
  const audioInput = Math.min(input, number(p.audio_input_tokens) ?? 0);
  const cachedAudioInput = Math.min(audioInput, cachedInput, number(p.cached_audio_input_tokens) ?? 0);
  const uncachedAudioInput = Math.max(0, audioInput - cachedAudioInput);
  const textInput = Math.max(0, input - audioInput);
  const cachedTextInput = Math.max(0, cachedInput - cachedAudioInput);
  const uncachedTextInput = Math.max(0, textInput - cachedTextInput);
  const tierInfo = resolveTierMultiplier(p.service_tier, tierMultipliers, overriddenTiers);
  const tierMult = tierInfo.multiplier;
  const inputRate = (rate.input_per_1m ?? 0) * tierMult;
  const cachedRate = (rate.cached_input_per_1m ?? rate.input_per_1m ?? 0) * tierMult;
  const cacheWriteRate = (rate.cache_write_per_1m ?? 0) * tierMult;
  const outputRate = (rate.output_per_1m ?? 0) * tierMult;
  const audioInputRate = (rate.audio_input_per_1m ?? rate.input_per_1m ?? 0) * tierMult;
  const cachedAudioInputRate = (rate.cached_audio_input_per_1m ?? rate.cached_input_per_1m ?? rate.input_per_1m ?? 0) * tierMult;
  const audioOutputRate = (rate.audio_output_per_1m ?? 0) * tierMult;
  // Cache writes are part of input_tokens, too. Charge a separately priced
  // write once at its full write rate. Older models bill all misses as input.
  // https://developers.openai.com/api/docs/guides/prompt-caching
  const ordinaryTextInput = rate.cache_write_per_1m ? Math.max(0, uncachedTextInput - writes) : uncachedTextInput;
  const uncached_input_usd = ordinaryTextInput / 1e6 * inputRate + uncachedAudioInput / 1e6 * audioInputRate;
  const cached_input_usd = cachedTextInput / 1e6 * cachedRate + cachedAudioInput / 1e6 * cachedAudioInputRate;
  const cache_write_usd = writes / 1e6 * cacheWriteRate;
  const audioOutput = rate.audio_output_per_1m != null ? Math.min(output, number(p.audio_output_tokens) ?? 0) : 0;
  const textOutput = Math.max(0, output - audioOutput);
  const output_usd = textOutput / 1e6 * outputRate + audioOutput / 1e6 * audioOutputRate;
  const cache_savings_usd =
    cachedTextInput / 1e6 * Math.max(0, inputRate - cachedRate) +
    cachedAudioInput / 1e6 * Math.max(0, audioInputRate - cachedAudioInputRate);

  // Unit estimates fill gaps in token telemetry. Only suppress unit/duration
  // billing when the model actually prices output tokens and output > 0.
  const hasTokenOutputPricing = (rate.output_per_1m ?? 0) > 0 || (rate.audio_output_per_1m ?? 0) > 0;
  const outputBilledByTokens = output > 0 && hasTokenOutputPricing;
  const quality = typeof p.image_quality === "string" ? p.image_quality.toLowerCase() : "auto";
  const units = rate.image_per_unit;
  const rawSeconds = number(p.audio_seconds);
  const rawChars = number(p.tts_characters);
  const seconds = rawSeconds ?? 0;
  const chars = rawChars ?? 0;
  let media_usd = 0;
  let usedUnitFallback = false;
  if (units && !outputBilledByTokens) {
    const unitPrice = Object.hasOwn(units, quality) ? units[quality] : units.auto ?? units.medium ?? 0;
    const count = number(p.images_generated) ?? 0;
    if (count > 0) {
      media_usd += count * unitPrice;
      usedUnitFallback = true;
    }
  }
  if (!outputBilledByTokens && rate.audio_per_min && seconds > 0) {
    media_usd += seconds / 60 * rate.audio_per_min;
  } else if (!outputBilledByTokens && rate.tts_per_1m_chars && chars > 0) {
    media_usd += chars / 1e6 * rate.tts_per_1m_chars;
    if (hasTokenOutputPricing) usedUnitFallback = true;
  }

  const isDurationOnly = Boolean(
    rate.audio_per_min > 0 &&
    !(rate.input_per_1m > 0) &&
    !hasTokenOutputPricing &&
    !(rate.tts_per_1m_chars > 0)
  );
  const isCharsOnly = Boolean(
    rate.tts_per_1m_chars > 0 &&
    !(rate.input_per_1m > 0) &&
    !hasTokenOutputPricing &&
    !(rate.audio_per_min > 0)
  );
  const missingRequiredMetric =
    (isDurationOnly && rawSeconds === undefined) ||
    (isCharsOnly && rawChars === undefined);

  const priced = matched_model !== null && !missingRequiredMetric;
  let pricing_confidence;
  if (!priced) {
    pricing_confidence = "unknown";
  } else if (baseRate.pricing_source || tierInfo.overridden) {
    pricing_confidence = "override";
  } else if (match_kind === "family_fallback" || usedUnitFallback || tierInfo.approximate || ambiguousLongContext) {
    pricing_confidence = "estimated";
  } else {
    pricing_confidence = "exact";
  }

  return {
    estimated_usd: uncached_input_usd + cached_input_usd + cache_write_usd + output_usd + media_usd,
    uncached_input_usd, cached_input_usd, cache_write_usd, output_usd, media_usd, cache_savings_usd,
    priced,
    pricing_source: baseRate.pricing_source ?? (priced ? "default" : "unpriced"),
    pricing_confidence,
    service_tier_multiplier: tierMult,
    matched_model
  };
}

const usdFormatter = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6
});

export function formatUsd(usd) {
  return usdFormatter.format(number(usd) ?? 0);
}
