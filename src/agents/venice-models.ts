import type { ModelDefinitionConfig } from "../config/types.js";
import { withKeyGuard } from "../infra/key-guard.js";

// Read once at load: compose sets KEY_GUARD when the container is made.
export const VENICE_BASE_URL = withKeyGuard("venice", "https://api.venice.ai/api/v1");
export const VENICE_DEFAULT_MODEL_ID = "qwen3-5-9b";
export const VENICE_DEFAULT_MODEL_REF = `venice/${VENICE_DEFAULT_MODEL_ID}`;

// Venice pricing comes from the live /models API (model_spec.pricing, USD per
// million tokens — see docs/plans/venice-per-token-pricing.md). Zero means
// "unpriced": the fail-closed fallback when the API omits pricing or discovery
// falls back to the static catalog.
export const VENICE_DEFAULT_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

/**
 * Complete catalog of Venice AI models.
 *
 * Venice provides two privacy modes:
 * - "private": Fully private inference, no logging, ephemeral
 * - "anonymized": Proxied through Venice with metadata stripped (for proprietary models)
 *
 * Note: The `privacy` field is included for documentation purposes but is not
 * propagated to ModelDefinitionConfig as it's not part of the core model schema.
 * Privacy mode is determined by the model itself, not configurable at runtime.
 *
 * This catalog serves as a fallback when the Venice API is unreachable.
 */
export const VENICE_MODEL_CATALOG = [
  // ============================================
  // PRIVATE MODELS (Fully private, no logging)
  // ============================================

  // GLM models
  {
    id: "zai-org-glm-5-1",
    name: "GLM 5.1",
    reasoning: true,
    input: ["text"],
    contextWindow: 200000,
    maxTokens: 24000,
    privacy: "private",
  },
  {
    id: "zai-org-glm-5",
    name: "GLM 5",
    reasoning: true,
    input: ["text"],
    contextWindow: 198000,
    maxTokens: 32000,
    privacy: "private",
  },
  {
    id: "olafangensan-glm-4.7-flash-heretic",
    name: "GLM 4.7 Flash Heretic",
    reasoning: true,
    input: ["text"],
    contextWindow: 200000,
    maxTokens: 24000,
    privacy: "private",
  },
  {
    id: "zai-org-glm-4.7-flash",
    name: "GLM 4.7 Flash",
    reasoning: true,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 16384,
    privacy: "private",
  },
  {
    id: "zai-org-glm-4.6",
    name: "GLM 4.6",
    reasoning: true,
    input: ["text"],
    contextWindow: 198000,
    maxTokens: 16384,
    privacy: "private",
  },
  {
    id: "zai-org-glm-4.7",
    name: "GLM 4.7",
    reasoning: true,
    input: ["text"],
    contextWindow: 198000,
    maxTokens: 16384,
    privacy: "private",
  },

  // Llama models
  {
    id: "llama-3.3-70b",
    name: "Llama 3.3 70B",
    reasoning: false,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 4096,
    privacy: "private",
  },
  {
    id: "llama-3.2-3b",
    name: "Llama 3.2 3B",
    reasoning: false,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 4096,
    privacy: "private",
  },
  {
    id: "hermes-3-llama-3.1-405b",
    name: "Hermes 3 Llama 3.1 405B",
    reasoning: false,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 16384,
    privacy: "private",
  },

  // Qwen models
  {
    id: "qwen-3-6-plus",
    name: "Qwen 3.6 Plus Uncensored",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1000000,
    maxTokens: 65536,
    privacy: "private",
  },
  {
    id: "qwen3-5-9b",
    name: "Qwen 3.5 9B",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 256000,
    maxTokens: 32768,
    privacy: "private",
  },
  {
    id: "qwen3-5-35b-a3b",
    name: "Qwen 3.5 35B",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 256000,
    maxTokens: 65536,
    privacy: "private",
  },
  {
    id: "qwen3-235b-a22b-thinking-2507",
    name: "Qwen3 235B Thinking",
    reasoning: true,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 16384,
    privacy: "private",
  },
  {
    id: "qwen3-235b-a22b-instruct-2507",
    name: "Qwen3 235B Instruct",
    reasoning: false,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 16384,
    privacy: "private",
  },
  {
    id: "qwen3-coder-480b-a35b-instruct",
    name: "Qwen3 Coder 480B",
    reasoning: false,
    input: ["text"],
    contextWindow: 256000,
    maxTokens: 65536,
    privacy: "private",
  },
  {
    id: "qwen3-coder-480b-a35b-instruct-turbo",
    name: "Qwen3 Coder 480B Turbo",
    reasoning: false,
    input: ["text"],
    contextWindow: 256000,
    maxTokens: 65536,
    privacy: "private",
  },
  {
    id: "qwen3-next-80b",
    name: "Qwen3 Next 80B",
    reasoning: false,
    input: ["text"],
    contextWindow: 256000,
    maxTokens: 16384,
    privacy: "private",
  },
  {
    id: "qwen3-vl-235b-a22b",
    name: "Qwen3 VL 235B (Vision)",
    reasoning: false,
    input: ["text", "image"],
    contextWindow: 256000,
    maxTokens: 16384,
    privacy: "private",
  },

  // DeepSeek
  {
    id: "deepseek-v3.2",
    name: "DeepSeek V3.2",
    reasoning: true,
    input: ["text"],
    contextWindow: 160000,
    maxTokens: 32768,
    privacy: "private",
  },

  // Venice-specific models
  {
    id: "venice-uncensored",
    name: "Venice Uncensored 1.1",
    reasoning: false,
    input: ["text"],
    contextWindow: 32000,
    maxTokens: 8192,
    privacy: "private",
  },
  {
    id: "venice-uncensored-role-play",
    name: "Venice Role Play Uncensored",
    reasoning: false,
    input: ["text", "image"],
    contextWindow: 128000,
    maxTokens: 4096,
    privacy: "private",
  },

  // Mistral models
  {
    id: "mistral-small-3-2-24b-instruct",
    name: "Mistral Small 3.2 24B",
    reasoning: false,
    input: ["text"],
    contextWindow: 256000,
    maxTokens: 16384,
    privacy: "private",
  },
  {
    id: "mistral-small-2603",
    name: "Mistral Small 4",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 256000,
    maxTokens: 65536,
    privacy: "private",
  },

  // Google Gemma models
  {
    id: "google.gemma-4-26b-a4b-it",
    name: "Google Gemma 4 26B",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 256000,
    maxTokens: 8192,
    privacy: "private",
  },
  {
    id: "google.gemma-4-31b-it",
    name: "Google Gemma 4 31B",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 256000,
    maxTokens: 8192,
    privacy: "private",
  },
  {
    id: "google-gemma-3-27b-it",
    name: "Google Gemma 3 27B",
    reasoning: false,
    input: ["text", "image"],
    contextWindow: 198000,
    maxTokens: 16384,
    privacy: "private",
  },

  // Arcee
  {
    id: "arcee-trinity-large-thinking",
    name: "Arcee Trinity Large Thinking",
    reasoning: true,
    input: ["text"],
    contextWindow: 256000,
    maxTokens: 65536,
    privacy: "private",
  },

  // OpenAI open-source
  {
    id: "openai-gpt-oss-120b",
    name: "OpenAI GPT OSS 120B",
    reasoning: false,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 16384,
    privacy: "private",
  },

  // Kimi models
  {
    id: "kimi-k2-thinking",
    name: "Kimi K2 Thinking",
    reasoning: true,
    input: ["text"],
    contextWindow: 256000,
    maxTokens: 65536,
    privacy: "private",
  },
  {
    id: "kimi-k2-5",
    name: "Kimi K2.5",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 256000,
    maxTokens: 65536,
    privacy: "private",
  },

  // MiniMax models
  {
    id: "minimax-m21",
    name: "MiniMax M2.1",
    reasoning: true,
    input: ["text"],
    contextWindow: 198000,
    maxTokens: 32768,
    privacy: "private",
  },
  {
    id: "minimax-m25",
    name: "MiniMax M2.5",
    reasoning: true,
    input: ["text"],
    contextWindow: 198000,
    maxTokens: 32768,
    privacy: "private",
  },

  // Nvidia models
  {
    id: "nvidia-nemotron-3-nano-30b-a3b",
    name: "NVIDIA Nemotron 3 Nano 30B",
    reasoning: false,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 16384,
    privacy: "private",
  },
  {
    id: "nvidia-nemotron-cascade-2-30b-a3b",
    name: "NVIDIA Nemotron Cascade 2 30B",
    reasoning: true,
    input: ["text"],
    contextWindow: 256000,
    maxTokens: 32768,
    privacy: "private",
  },

  // xAI / Grok models
  {
    id: "grok-41-fast",
    name: "Grok 4.1 Fast",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1000000,
    maxTokens: 30000,
    privacy: "private",
  },
  {
    id: "grok-4-20-beta",
    name: "Grok 4.20 Beta",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 2000000,
    maxTokens: 128000,
    privacy: "private",
  },
  {
    id: "grok-4-20-multi-agent-beta",
    name: "Grok 4.20 Multi-Agent Beta",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 2000000,
    maxTokens: 128000,
    privacy: "private",
  },

  // ============================================
  // ANONYMIZED MODELS (Proxied through Venice)
  // ============================================

  // GLM (anonymized)
  {
    id: "z-ai-glm-5-turbo",
    name: "GLM 5 Turbo (via Venice)",
    reasoning: true,
    input: ["text"],
    contextWindow: 200000,
    maxTokens: 32768,
    privacy: "anonymized",
  },
  {
    id: "z-ai-glm-5v-turbo",
    name: "GLM 5V Turbo (via Venice)",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 200000,
    maxTokens: 32768,
    privacy: "anonymized",
  },

  // Qwen (anonymized)
  {
    id: "qwen3-5-397b-a17b",
    name: "Qwen 3.5 397B (via Venice)",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 128000,
    maxTokens: 32768,
    privacy: "anonymized",
  },

  // Anthropic (via Venice)
  {
    id: "claude-opus-4-6",
    name: "Claude Opus 4.6 (via Venice)",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1000000,
    maxTokens: 128000,
    privacy: "anonymized",
  },
  {
    id: "claude-opus-4-6-fast",
    name: "Claude Opus 4.6 Fast (via Venice)",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1000000,
    maxTokens: 128000,
    privacy: "anonymized",
  },
  {
    id: "claude-opus-4-5",
    name: "Claude Opus 4.5 (via Venice)",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 198000,
    maxTokens: 32768,
    privacy: "anonymized",
  },
  {
    id: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6 (via Venice)",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1000000,
    maxTokens: 64000,
    privacy: "anonymized",
  },
  {
    id: "claude-sonnet-4-5",
    name: "Claude Sonnet 4.5 (via Venice)",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 198000,
    maxTokens: 64000,
    privacy: "anonymized",
  },

  // OpenAI (via Venice)
  {
    id: "openai-gpt-52",
    name: "GPT-5.2 (via Venice)",
    reasoning: true,
    input: ["text"],
    contextWindow: 256000,
    maxTokens: 65536,
    privacy: "anonymized",
  },
  {
    id: "openai-gpt-52-codex",
    name: "GPT-5.2 Codex (via Venice)",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 256000,
    maxTokens: 65536,
    privacy: "anonymized",
  },
  {
    id: "openai-gpt-53-codex",
    name: "GPT-5.3 Codex (via Venice)",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 400000,
    maxTokens: 128000,
    privacy: "anonymized",
  },
  {
    id: "openai-gpt-54",
    name: "GPT-5.4 (via Venice)",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1000000,
    maxTokens: 131072,
    privacy: "anonymized",
  },
  {
    id: "openai-gpt-54-pro",
    name: "GPT-5.4 Pro (via Venice)",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1000000,
    maxTokens: 128000,
    privacy: "anonymized",
  },
  {
    id: "openai-gpt-54-mini",
    name: "GPT-5.4 Mini (via Venice)",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 400000,
    maxTokens: 128000,
    privacy: "anonymized",
  },
  {
    id: "openai-gpt-4o-2024-11-20",
    name: "GPT-4o (via Venice)",
    reasoning: false,
    input: ["text", "image"],
    contextWindow: 128000,
    maxTokens: 16384,
    privacy: "anonymized",
  },
  {
    id: "openai-gpt-4o-mini-2024-07-18",
    name: "GPT-4o Mini (via Venice)",
    reasoning: false,
    input: ["text", "image"],
    contextWindow: 128000,
    maxTokens: 16384,
    privacy: "anonymized",
  },

  // Google (via Venice)
  {
    id: "gemini-3-1-pro-preview",
    name: "Gemini 3.1 Pro (via Venice)",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1000000,
    maxTokens: 32768,
    privacy: "anonymized",
  },
  {
    id: "gemini-3-flash-preview",
    name: "Gemini 3 Flash (via Venice)",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 256000,
    maxTokens: 65536,
    privacy: "anonymized",
  },

  // MiniMax (anonymized)
  {
    id: "minimax-m27",
    name: "MiniMax M2.7 (via Venice)",
    reasoning: true,
    input: ["text"],
    contextWindow: 198000,
    maxTokens: 32768,
    privacy: "anonymized",
  },

  // Mercury
  {
    id: "mercury-2",
    name: "Mercury 2 (via Venice)",
    reasoning: true,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 50000,
    privacy: "anonymized",
  },

  // Aion
  {
    id: "aion-labs.aion-2-0",
    name: "Aion 2.0 (via Venice)",
    reasoning: true,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 32768,
    privacy: "anonymized",
  },
] as const;

export type VeniceCatalogEntry = (typeof VENICE_MODEL_CATALOG)[number];

/**
 * Build a ModelDefinitionConfig from a Venice catalog entry.
 *
 * Note: The `privacy` field from the catalog is not included in the output
 * as ModelDefinitionConfig doesn't support custom metadata fields. Privacy
 * mode is inherent to each model and documented in the catalog/docs.
 */
export function buildVeniceModelDefinition(entry: VeniceCatalogEntry): ModelDefinitionConfig {
  return {
    id: entry.id,
    name: entry.name,
    reasoning: entry.reasoning,
    input: [...entry.input],
    cost: VENICE_DEFAULT_COST,
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    // Avoid usage-only streaming chunks that can break OpenAI-compatible parsers.
    // See: https://github.com/openclaw/openclaw/issues/15819
    compat: {
      supportsUsageInStreaming: false,
    },
  };
}

type VeniceModelCost = NonNullable<ModelDefinitionConfig["cost"]>;

export type VeniceDiscoverySource = "api" | "fallback";

export interface VeniceDiscoveryResult {
  models: ModelDefinitionConfig[];
  /** "api": live discovery succeeded — authoritative for cost. "fallback": static catalog. */
  source: VeniceDiscoverySource;
}

interface VenicePricingRate {
  usd?: number;
}

// Known base-tier rate fields plus unknown keys (context-tier objects like
// `extended` carry a `context_token_threshold` — detected for the tier warn).
export interface VenicePricing {
  input?: VenicePricingRate;
  output?: VenicePricingRate;
  cache_input?: VenicePricingRate;
  cache_write?: VenicePricingRate;
  [key: string]: unknown;
}

const usdRate = (rate: unknown): number | null => {
  if (!rate || typeof rate !== "object") {
    return null;
  }
  const value = (rate as VenicePricingRate).usd;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
};

/**
 * Map Venice API per-model pricing (USD per million tokens) to a model cost.
 * Fail-closed: a missing/malformed rate prices at $0 with one warn per model —
 * never a guessed or sibling-model price. Context-tiered pricing (a tier object
 * with `context_token_threshold`) is flagged; only the base tier is used.
 * Plan: docs/plans/venice-per-token-pricing.md §Design 1 + §Design 4.
 */
export function veniceCostFromPricing(modelId: string, pricing?: VenicePricing): VeniceModelCost {
  const rates = {
    input: usdRate(pricing?.input),
    output: usdRate(pricing?.output),
    cache_input: usdRate(pricing?.cache_input),
    cache_write: usdRate(pricing?.cache_write),
  };
  const missing = Object.entries(rates)
    .filter(([, value]) => value === null)
    .map(([field]) => field);
  if (missing.length > 0) {
    console.warn(
      `[venice-models] ${modelId}: no usable pricing for ${missing.join(", ")} — pricing those at $0 (fail-closed)`,
    );
  }
  for (const [tierKey, tier] of Object.entries(pricing ?? {})) {
    if (tier && typeof tier === "object" && "context_token_threshold" in tier) {
      const threshold = (tier as { context_token_threshold?: unknown }).context_token_threshold;
      console.warn(
        `[venice-models] ${modelId}: context-tiered pricing detected ("${tierKey}", threshold ${String(threshold)}) — using base tier; turns above the threshold will under-report cost`,
      );
    }
  }
  return {
    input: rates.input ?? 0,
    output: rates.output ?? 0,
    cacheRead: rates.cache_input ?? 0,
    cacheWrite: rates.cache_write ?? 0,
  };
}

const modelId = (model: { id?: unknown }): string =>
  typeof model.id === "string" ? model.id.trim() : "";

/**
 * A successful API discovery is authoritative for the cost of every id it
 * returns (plan §Design 3): replace `cost` on retained entries for matching
 * ids — including with a fail-closed zero — keeping every other field.
 */
export function refreshVeniceCosts<T extends { id?: unknown; cost?: unknown }>(
  retained: T[],
  authoritative: Array<{ id?: unknown; cost?: unknown }>,
): T[] {
  const costById = new Map<string, unknown>();
  for (const model of authoritative) {
    const id = modelId(model);
    if (id && model.cost !== undefined) {
      costById.set(id, model.cost);
    }
  }
  return retained.map((model) => {
    const id = modelId(model);
    return id && costById.has(id) ? { ...model, cost: costById.get(id) } : model;
  });
}

/**
 * Reconcile the Venice model list that will be written to models.json against
 * the cached list (plan §Design 3, Rev 5 + impl notes). Authority is id-based,
 * never count-based:
 * - ids the raw API discovery returned keep their (already API-priced) new
 *   entry — the only cost-authoritative source;
 * - ids the API did NOT return keep the new entry's fields but restore the
 *   cached cost when one exists (the zero-cost onboard catalog or fallback
 *   must never clobber a last-known-good price);
 * - cached ids missing from the new list entirely are appended (delisted
 *   models stay usable at their last-known price).
 * The caller keeps the NEW provider object (apiKey/baseUrl stay fresh) and
 * only swaps in the reconciled model list.
 */
export function reconcileVeniceModels<T extends { id?: unknown; cost?: unknown }>(params: {
  cachedModels: T[];
  newModels: T[];
  /** Raw API-discovered list — the only cost-authoritative set. Empty when discovery fell back or never ran. */
  apiModels?: Array<{ id?: unknown; cost?: unknown }>;
}): { models: T[]; restoredCostCount: number; preservedIdCount: number } {
  const { cachedModels, newModels } = params;
  const apiIds = new Set((params.apiModels ?? []).map(modelId).filter(Boolean));
  const cacheById = new Map<string, T>();
  for (const model of cachedModels) {
    const id = modelId(model);
    if (id) {
      cacheById.set(id, model);
    }
  }
  let restoredCostCount = 0;
  const newIds = new Set<string>();
  const reconciled = newModels.map((model) => {
    const id = modelId(model);
    if (!id) {
      return model;
    }
    newIds.add(id);
    if (apiIds.has(id)) {
      return model;
    }
    const cached = cacheById.get(id);
    if (cached && cached.cost !== undefined) {
      restoredCostCount += 1;
      return { ...model, cost: cached.cost };
    }
    return model;
  });
  const kept = cachedModels.filter((model) => {
    const id = modelId(model);
    return id.length > 0 && !newIds.has(id);
  });
  return {
    models: [...reconciled, ...kept],
    restoredCostCount,
    preservedIdCount: kept.length,
  };
}

// Venice API response types
interface VeniceModelSpec {
  name: string;
  privacy: "private" | "anonymized";
  availableContextTokens: number;
  maxCompletionTokens?: number;
  capabilities: {
    supportsReasoning: boolean;
    supportsVision: boolean;
    supportsFunctionCalling: boolean;
  };
  pricing?: VenicePricing;
}

interface VeniceModel {
  id: string;
  model_spec: VeniceModelSpec;
}

interface VeniceModelsResponse {
  data: VeniceModel[];
}

function coercePositiveNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  if (value <= 0) {
    return null;
  }
  return Math.floor(value);
}

function resolveVeniceMaxTokens(params: {
  maxCompletionTokens: unknown;
  contextWindow: unknown;
  fallbackMaxTokens: number;
}): number {
  const completionLimit = coercePositiveNumber(params.maxCompletionTokens);
  const contextWindow = coercePositiveNumber(params.contextWindow);
  const fallback = coercePositiveNumber(params.fallbackMaxTokens) ?? 8192;

  const raw = completionLimit ?? fallback;
  return contextWindow ? Math.min(raw, contextWindow) : raw;
}

/**
 * Discover models from Venice API with fallback to static catalog.
 * The /models endpoint currently answers without auth, but the Venice API
 * docs require `Authorization: Bearer` on all requests — pass the key when
 * one is available so discovery keeps working if that is ever enforced.
 */
export async function discoverVeniceModels(apiKey?: string): Promise<VeniceDiscoveryResult> {
  // Skip API discovery in test environment. Static catalog = "fallback":
  // never authoritative for cost (plan §Design 3, Rev 5).
  if (process.env.NODE_ENV === "test" || process.env.VITEST) {
    return { models: VENICE_MODEL_CATALOG.map(buildVeniceModelDefinition), source: "fallback" };
  }

  async function attemptDiscovery(timeoutMs: number): Promise<ModelDefinitionConfig[] | null> {
    try {
      const response = await fetch(`${VENICE_BASE_URL}/models`, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      });

      if (!response.ok) {
        console.warn(`[venice-models] Failed to discover models: HTTP ${response.status}`);
        return null;
      }

      const data = (await response.json()) as VeniceModelsResponse;
      if (!Array.isArray(data.data) || data.data.length === 0) {
        console.warn("[venice-models] No models found from API");
        return null;
      }

      // Merge discovered models with catalog metadata
      const catalogById = new Map<string, VeniceCatalogEntry>(
        VENICE_MODEL_CATALOG.map((m) => [m.id, m]),
      );
      const models: ModelDefinitionConfig[] = [];

      for (const apiModel of data.data) {
        const catalogEntry = catalogById.get(apiModel.id);
        if (catalogEntry) {
          const contextWindow =
            coercePositiveNumber(apiModel.model_spec.availableContextTokens) ??
            catalogEntry.contextWindow;
          const maxTokens = resolveVeniceMaxTokens({
            maxCompletionTokens: apiModel.model_spec.maxCompletionTokens,
            contextWindow,
            fallbackMaxTokens: catalogEntry.maxTokens,
          });
          models.push({
            ...buildVeniceModelDefinition(catalogEntry),
            contextWindow,
            maxTokens,
            cost: veniceCostFromPricing(apiModel.id, apiModel.model_spec.pricing),
          });
        } else {
          const isReasoning =
            apiModel.model_spec.capabilities.supportsReasoning ||
            apiModel.id.toLowerCase().includes("thinking") ||
            apiModel.id.toLowerCase().includes("reason") ||
            apiModel.id.toLowerCase().includes("r1");

          const hasVision = apiModel.model_spec.capabilities.supportsVision;

          models.push({
            id: apiModel.id,
            name: apiModel.model_spec.name || apiModel.id,
            reasoning: isReasoning,
            input: hasVision ? ["text", "image"] : ["text"],
            cost: veniceCostFromPricing(apiModel.id, apiModel.model_spec.pricing),
            contextWindow:
              coercePositiveNumber(apiModel.model_spec.availableContextTokens) ?? 128000,
            maxTokens: resolveVeniceMaxTokens({
              maxCompletionTokens: apiModel.model_spec.maxCompletionTokens,
              contextWindow: apiModel.model_spec.availableContextTokens,
              fallbackMaxTokens: 8192,
            }),
            compat: {
              supportsUsageInStreaming: false,
            },
          });
        }
      }

      return models.length > 0 ? models : null;
    } catch (error) {
      console.warn(`[venice-models] Discovery attempt failed: ${String(error)}`);
      return null;
    }
  }

  // First attempt with 15s timeout
  const first = await attemptDiscovery(15_000);
  if (first) {
    return { models: first, source: "api" };
  }

  // Retry once after 1s delay with 10s timeout
  console.warn("[venice-models] Retrying discovery in 1s...");
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const second = await attemptDiscovery(10_000);
  if (second) {
    return { models: second, source: "api" };
  }

  // Fall back to static catalog (zero-cost — never authoritative for cost)
  console.warn("[venice-models] All discovery attempts failed, using static catalog");
  return { models: VENICE_MODEL_CATALOG.map(buildVeniceModelDefinition), source: "fallback" };
}
