const logger = require("./logger");
const { LANGUAGES } = require("./languages");
const { streamChatCompletion } = require("./llm-stream");

const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";
// Current production/preview models on GroqCloud (https://console.groq.com/docs/models).
// The 2026 deprecations removed groq/compound*, llama-3.1-8b-instant,
// llama-3.3-70b-versatile and qwen/qwen3.6-27b for free/developer keys, so they must
// not be probed or rotated anymore (requests to them now fail).
const DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b";

const GROQ_MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];

// Old model IDs kept for configs/URLs created before the 2026 deprecations. Resolve them
// to Groq's recommended replacements so an existing addon install keeps working instead
// of failing with "model_decommissioned".
const GROQ_MODEL_ALIASES = {
    "groq/compound": "openai/gpt-oss-120b",
    "groq/compound-mini": "openai/gpt-oss-20b",
    "llama-3.1-8b-instant": "openai/gpt-oss-20b",
    "llama-3.3-70b-versatile": "openai/gpt-oss-120b",
    "qwen/qwen3.6-27b": "qwen/qwen3.8-27b",
    "qwen/qwen3-32b": "openai/gpt-oss-120b",
    "meta-llama/llama-4-scout-17b-16e-instruct": "openai/gpt-oss-120b",
    "meta-llama/llama-4-maverick-17b-128e-instruct": "openai/gpt-oss-120b",
    "moonshotai/kimi-k2-instruct-0905": "openai/gpt-oss-120b",
};

const GROQ_CHUNK_SIZE_REASONING = 50;
// Reasoning models generate internal "thinking" tokens that count against the completion
// budget, so they need smaller chunks to leave room for the actual answer. Non-reasoning
// models can handle larger chunks, which amortises the per-request system-prompt overhead
// (fewer requests => fewer tokens spent repeating the prompt).
const GROQ_CHUNK_SIZE_NON_REASONING = 100;
const GROQ_MAX_TOKENS = 4000;
// GPT-OSS burns reasoning tokens against max_completion_tokens. Qwen 3.8 runs with
// reasoning disabled for translation, so it can use the larger (cheaper) chunk size.
const REASONING_MODELS = new Set(["openai/gpt-oss-120b", "openai/gpt-oss-20b"]);

function chunkSizeForModel(model) {
    return REASONING_MODELS.has(model) ? GROQ_CHUNK_SIZE_REASONING : GROQ_CHUNK_SIZE_NON_REASONING;
}
// When a model returns 429 with a short "try again in Xs" (per-minute TPM limits),
// retry the SAME model once after that backoff instead of immediately moving on.
const RETRY_BACKOFF_MAX_MS = 15_000;
// Cooldown applied to a model after a 429, so it is skipped by the round-robin /
// fallback chain for a while. Capped so a daily (TPD) limit does not block a model
// for a whole day in-process.
const CIRCUIT_COOLDOWN_DEFAULT_MS = 60_000;
const CIRCUIT_COOLDOWN_MAX_MS = 5 * 60_000;

// Tracks per-model rate-limit state so recently-429'd models are temporarily skipped,
// avoiding wasted requests against a model that is still cooling down.
class ModelCircuitBreaker {
    constructor() {
        this.openUntil = new Map();
    }

    markRateLimited(model, cooldownMs = CIRCUIT_COOLDOWN_DEFAULT_MS) {
        const clamped = Math.min(Math.max(cooldownMs, 0), CIRCUIT_COOLDOWN_MAX_MS);
        this.openUntil.set(model, Date.now() + clamped);
    }

    markHealthy(model) {
        this.openUntil.delete(model);
    }

    isOpen(model) {
        const until = this.openUntil.get(model);
        if (!until) return false;
        if (Date.now() >= until) {
            this.openUntil.delete(model);
            return false;
        }
        return true;
    }

    // Models not currently in cooldown. If every model is open, return all of them
    // so we never end up with an empty set (we still attempt rather than give up).
    // `entries` are pool objects; keyOf must mirror the key used by markRateLimited.
    available(entries, keyOf = defaultModelKey) {
        const usable = entries.filter((entry) => !this.isOpen(keyOf(entry)));
        if (usable.length === 0 && entries.length > 0) {
            logger.warn("all Groq models are in rate-limit cooldown; attempting anyway", {
                models: entries.map(keyOf),
            });
            return entries;
        }
        return usable;
    }

    reset() {
        this.openUntil.clear();
    }
}

function defaultModelKey(entry) {
    return `${entry.providerId}:${entry.model}`;
}

const breaker = new ModelCircuitBreaker();

// Parse Groq's "Please try again in 13m32.16s" / "23.8s" / "1h2m26s" into milliseconds.
function parseRetryAfterMs(message) {
    const match = String(message || "").match(/try again in\s+([0-9hms.]+)/i);
    if (!match) return null;
    const token = match[1];
    let total = 0;
    const hours = token.match(/(\d+)h/);
    if (hours) total += Number(hours[1]) * 3600;
    const minutes = token.match(/(\d+)m(?!s)/);
    if (minutes) total += Number(minutes[1]) * 60;
    const seconds = token.match(/(\d+(?:\.\d+)?)s/);
    if (seconds) total += Number(seconds[1]);
    return total > 0 ? total * 1000 : null;
}

const LANGUAGE_LABELS = buildLanguageLabels();

function buildLanguageLabels() {
    const labels = {};
    for (const { code, label, stremio } of LANGUAGES) {
        labels[String(code).toLowerCase()] = label;
        labels[String(stremio).toLowerCase()] = label;
    }
    return labels;
}

function languageLabel(code) {
    const key = String(code || "").toLowerCase();
    return LANGUAGE_LABELS[key] || code || "Vietnamese";
}

function chunkArray(array, chunkSize) {
    const results = [];
    for (let i = 0; i < array.length; i += chunkSize) {
        results.push(array.slice(i, i + chunkSize));
    }
    return results;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function groqApiKey(config) {
    return (config?.groqApiKey || process.env.GROQ_API_KEY || "").trim();
}

function groqModel(config) {
    const configured = config?.groqModel || process.env.GROQ_MODEL;
    return resolveGroqModel(configured || DEFAULT_GROQ_MODEL);
}

function resolveGroqModel(model) {
    const trimmed = String(model || "").trim();
    if (!trimmed) return DEFAULT_GROQ_MODEL;
    return GROQ_MODEL_ALIASES[trimmed] || trimmed;
}

// Per-model request tuning. Groq reasoning models accept these fields; generic
// OpenAI-compatible providers do not, so only apply them to the Groq provider.
function groqRequestOptions(model, maxTokens) {
    if (model === "openai/gpt-oss-120b" || model === "openai/gpt-oss-20b") {
        // Translation does not need deep reasoning: low effort saves tokens/latency and
        // hiding the reasoning keeps the answer (and the parser) clean.
        return { maxCompletionTokens: maxTokens, reasoningEffort: "low", includeReasoning: false };
    }
    if (model === "qwen/qwen3.8-27b") {
        // Qwen 3.8 supports disabling reasoning entirely, which is ideal for subtitles.
        return { maxCompletionTokens: maxTokens, reasoningEffort: "none" };
    }
    return { maxTokens };
}

function requestOptionsFor(entry, maxTokens) {
    return entry.providerId === "groq" ? groqRequestOptions(entry.model, maxTokens) : { maxTokens };
}

// Generic OpenAI-compatible provider (e.g. OpenRouter, NVIDIA NIM, Cerebras, DeepSeek).
// Configured via env so the user can add free model sources to the rotation pool.
function llmBaseUrl() {
    return (process.env.LLM_BASE_URL || "").trim();
}

function llmApiKey() {
    return (process.env.LLM_API_KEY || "").trim();
}

function llmModels() {
    const raw = (process.env.LLM_MODELS || "").trim();
    if (!raw) return [];
    return raw
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean);
}

// Each provider exposes an OpenAI-compatible chat completions endpoint + a model list.
function getProviders(config) {
    const primary = groqModel(config);
    const providers = [
        {
            id: "groq",
            baseUrl: GROQ_API_URL,
            apiKey: groqApiKey(config),
            // Include a configured model even if this build predates it, so a user can
            // opt into a newer Groq model without waiting for a code update.
            models: GROQ_MODELS.includes(primary) ? GROQ_MODELS : [primary, ...GROQ_MODELS],
        },
    ];

    const baseUrl = llmBaseUrl();
    const apiKey = llmApiKey();
    const models = llmModels();
    if (baseUrl && apiKey && models.length > 0) {
        providers.push({ id: "llm", baseUrl, apiKey, models });
    }
    return providers;
}

// Flat list of { providerId, baseUrl, apiKey, model } for the whole rotation pool.
// Only includes models whose provider actually has an API key configured.
function getAllPoolModels(config) {
    const pool = [];
    for (const p of getProviders(config)) {
        if (!p.apiKey) continue;
        for (const model of p.models) {
            pool.push({ providerId: p.id, baseUrl: p.baseUrl, apiKey: p.apiKey, model });
        }
    }
    return pool;
}

async function testGroqApiKey(config) {
    const apiKey = groqApiKey(config);
    if (!apiKey) {
        return { ok: false, status: 401, message: "Missing Groq API key" };
    }

    const model = groqModel(config);
    try {
        // Stream the probe so a slow-to-first-token model (NVIDIA NIM, large Groq models) does
        // not hang or time out the key test. A 429 here means the KEY is valid but the chosen
        // model is momentarily rate-limited — not a bad key. We surface that distinctly so the
        // UI can say "key ok, model rate-limited" instead of "API key không hợp lệ".
        const { response, data } = await streamChatCompletion({
            endpoint: GROQ_API_URL,
            apiKey,
            model,
            messages: [
                { role: "system", content: "You are a translation assistant. Reply with the single word: ok" },
                { role: "user", content: "ping" },
            ],
            options: { temperature: 0, ...groqRequestOptions(model, 16) },
        });

        if (response.ok) {
            return {
                ok: true,
                status: 200,
                model,
                message: "Groq API key is valid",
                preview: data.choices?.[0]?.message?.content,
            };
        }

        if (response.status === 429) {
            // Key accepted by the API; only this model is rate-limited right now. The addon
            // still works (it falls back across all models), so treat the key as valid.
            return {
                ok: true,
                status: 429,
                rateLimited: true,
                model,
                message: `Key hợp lệ, nhưng model "${model}" đang giới hạn tốc độ. Thử model khác — addon vẫn fallback tự động.`,
            };
        }

        if (response.status === 401) {
            return { ok: false, status: 401, message: data.error?.message || "Invalid Groq API key" };
        }

        return {
            ok: false,
            status: response.status,
            message: data.error?.message || `${response.status} ${response.statusText}`,
        };
    } catch (error) {
        return { ok: false, status: 0, message: error.message || "Network error contacting Groq API" };
    }
}

function buildSystemInstruction(config) {
    const target = languageLabel(config?.groqTargetLanguage || config?.targetLanguage || "vi");
    const source = languageLabel(config?.groqSourceLanguage || config?.sourceLanguage || "en");

    return `# VIETNAMESE MOVIE SUBTITLE TRANSLATION

You are a master cinema/Asian-drama subtitle translator. Translate the subtitles from ${source} to natural, cinematic ${target} suitable for ${target} voice narration (TTS / voice dubbing).

* Translate the ACTUAL dialogue and lyrics, not on-screen text.
* Preserve the original meaning, context, emotion, personality, and speaking style.
* Use natural, localized ${target} rather than literal word-for-word translation.
* Follow high-quality cinema / Asian-drama subtitle conventions.
* Use appropriate, consistent ${target} pronouns based on the characters' relationship, age, status, and context. Prefer natural forms such as Anh-Em, Tớ-Cậu, Tôi-Anh, Hắn-Tôi, etc.
* AVOID "Mày-Tao" and avoid profanity. Use natural but non-profane ${target} equivalents while preserving the original emotional intensity.
* Keep character names, terminology, and pronouns CONSISTENT throughout.
* Translate slang, idioms, humor, romance, sarcasm, and emotional expressions naturally for ${target} audiences.
* Do NOT add explanations, narration, actions, visual descriptions, or extra details that are not in the source. Do NOT invent missing dialogue.
* Correct obvious subtitle/OCR errors ONLY when the intended meaning is clear.
* Keep the ${target} concise and natural for TTS / voice dubbing while preserving meaning.

### ALIGNMENT (critical)
* Each input line is ONE subtitle cue tied to a fixed timestamp. Translating out of order, merging, or splitting lines breaks the subtitle-to-video sync.
* Output EXACTLY one translated line per input line, in the SAME order, newline-separated.
* NEVER merge two input lines into one, NEVER split one input line into two, NEVER skip or add lines.
* Keep multi-line cue content on a SINGLE output line (join internal line breaks with a space).

### PRIORITY
Meaning -> Context -> Character voice -> Natural ${target} -> Consistent pronouns -> Subtitle format.

### OUTPUT FORMAT
Output ONLY the translated lines. No numbering, no quotes, no notes, no blank lines, no <think> blocks, no preamble, no trailing text.`;
}

async function translateGroqBatch(texts, config) {
    if (!texts || !Array.isArray(texts) || texts.length === 0) return [];

    const pool = getAllPoolModels(config);
    if (pool.length === 0) {
        // No usable key/model => we cannot translate. Throw so the caller serves a
        // Vietnamese notice instead of silently returning the source text.
        logger.error("Missing API key / model for translation");
        throw new Error("Missing API key for translation");
    }

    // Primary model first, then the rest of the pool (other Groq models + any generic LLM
    // provider models) as a fallback chain. ALL pool models are eligible — including
    // reasoning models — so an "available" model is always tried even if the primary is
    // rate-limited. Chunk size is chosen per model at attempt time (see translateChunkWithFallback).
    const primary = groqModel(config);
    const baseChain = [...pool.filter((m) => m.model === primary), ...pool.filter((m) => m.model !== primary)];

    // Batch unit = the primary model's preferred chunk size (large for non-reasoning).
    // Each batch is then sub-chunked per attempted model, so reasoning models still work.
    const batchChunkSize = chunkSizeForModel(primary);
    const batches = chunkArray(texts, batchChunkSize);
    let allTranslated = [];

    for (let i = 0; i < batches.length; i += 1) {
        if (i > 0) {
            await delay(1000);
        }
        // Round-robin the starting model per batch so quota is spread evenly across all
        // models/providers. Models in rate-limit cooldown are skipped entirely.
        const available = breaker.available(baseChain);
        const rotated = rotate(available, i % available.length);
        const context = allTranslated.slice(-3);
        const result = await translateChunkWithFallback(batches[i], config, rotated, context);
        allTranslated = allTranslated.concat(result);
    }

    return allTranslated;
}

function rotate(array, positions) {
    const n = array.length;
    if (!n) return array;
    const k = ((positions % n) + n) % n;
    return array.slice(k).concat(array.slice(0, k));
}

// Streaming chat completion. Large hosted models (NVIDIA NIM: Nemotron, MiniMax, GLM,
// DeepSeek) have a long time-to-first-token; a non-streaming request waits for the whole
// completion before the first byte, so app-level timeouts fire while the provider is still
// generating. Streaming flushes tokens immediately, keeping the connection alive and turning
// "timed out" into "worked". Returns a non-streaming-shaped { response, data } so the rest of
// the translation pipeline is unchanged. Idle + total timeouts abort a truly dead connection so
// the caller falls back to the next model instead of hanging forever.
async function chatCompletion(entry, systemInstruction, userPrompt, options = {}) {
    return streamChatCompletion({
        endpoint: entry.baseUrl,
        apiKey: entry.apiKey,
        model: entry.model,
        messages: [
            { role: "system", content: systemInstruction },
            { role: "user", content: userPrompt },
        ],
        options: { temperature: 0.2, ...options },
    });
}

async function translateChunkWithFallback(batch, config, fallbackModels, previousTranslations) {
    const sourceLabel = languageLabel(config?.groqSourceLanguage || "en");
    const targetLabel = languageLabel(config?.groqTargetLanguage || config?.targetLanguage || "vi");
    const systemInstruction = buildSystemInstruction(config);

    const contextLines = Array.isArray(previousTranslations) ? previousTranslations.filter((t) => t).slice(-3) : [];
    const contextBlock =
        contextLines.length > 0
            ? `Context (already translated, for consistency only — do NOT repeat these in output):\n${contextLines.join("\n")}\n\n`
            : "";
    const alignmentNote = (n) =>
        `There are EXACTLY ${n} input lines below. Return EXACTLY ${n} translated lines, in the same order, one per line. Do NOT merge, split, skip, or add any line — a wrong count breaks subtitle-to-video sync. Any other count is a failure.`;

    async function tryModel(entry) {
        const modelKey = `${entry.providerId}:${entry.model}`;
        if (breaker.isOpen(modelKey)) {
            logger.debug("skipping model in cooldown", { model: modelKey });
            return { ok: false, reason: "cooldown" };
        }

        const subChunkSize = chunkSizeForModel(entry.model);
        const subChunks = chunkArray(batch, subChunkSize);
        const requestOptions = requestOptionsFor(entry, GROQ_MAX_TOKENS);
        const out = [];

        for (const sub of subChunks) {
            const numbered = sub.map((line, idx) => `${idx + 1}. ${line}`).join("\n");
            const userPrompt = `${contextBlock}${alignmentNote(sub.length)}\n\nTranslate each of the following ${sub.length} subtitle lines from ${sourceLabel} to ${targetLabel}, in context. Output one translated line per input line, same order, no numbering, no extra text:\n\n${numbered}`;

            let { response, data } = await chatCompletion(entry, systemInstruction, userPrompt, requestOptions);

            if (response.status === 429) {
                const retryAfterMs = parseRetryAfterMs(data.error?.message);
                if (retryAfterMs !== null && retryAfterMs <= RETRY_BACKOFF_MAX_MS) {
                    logger.info("model rate-limited, retrying same model after backoff", {
                        backoffMs: retryAfterMs,
                        model: modelKey,
                    });
                    await delay(retryAfterMs);
                    ({ response, data } = await chatCompletion(
                        entry,
                        systemInstruction,
                        userPrompt,
                        requestOptions,
                    ));
                }
            }

            if (!response.ok) {
                if (response.status === 429) {
                    const retryAfterMs = parseRetryAfterMs(data.error?.message);
                    breaker.markRateLimited(modelKey, retryAfterMs ?? CIRCUIT_COOLDOWN_DEFAULT_MS);
                }
                logger.warn("model sub-chunk failed, will try next model", {
                    message: data.error?.message,
                    model: modelKey,
                    status: response.status,
                });
                return { ok: false, reason: "http_error" };
            }

            const content = data.choices?.[0]?.message?.content || "";
            const translatedLines = parseTranslations(content, sub.length);
            if (translatedLines.length !== sub.length) {
                logger.warn("line count mismatch, will try next model", {
                    expected: sub.length,
                    model: modelKey,
                    received: translatedLines.length,
                });
                return { ok: false, reason: "mismatch" };
            }
            out.push(...translatedLines);
        }

        breaker.markHealthy(modelKey);
        return { ok: true, translations: out };
    }

    for (let attempt = 0; attempt < fallbackModels.length; attempt += 1) {
        if (attempt > 0) {
            await delay(800);
        }
        const entry = fallbackModels[attempt];
        try {
            const result = await tryModel(entry);
            if (result.ok) {
                if (attempt > 0) {
                    logger.info("translation succeeded via fallback model", {
                        fallbackModel: `${entry.providerId}:${entry.model}`,
                        primaryModel: `${fallbackModels[0].providerId}:${fallbackModels[0].model}`,
                    });
                }
                return result.translations;
            }
        } catch (err) {
            logger.warn("fetch error, trying next model", {
                error: err.message,
                model: `${entry.providerId}:${entry.model}`,
            });
        }
    }

    logger.error("All models failed for batch", { batchSize: batch.length });
    throw new Error("All models failed for chunk");
}
function parseTranslations(content, _expectedCount) {
    const raw = String(content || "");
    const OPEN = "<" + "think" + ">";
    const CLOSE = "</" + "think" + ">";
    let cleaned = raw;
    const lastClose = cleaned.lastIndexOf(CLOSE);
    if (lastClose !== -1) {
        cleaned = cleaned.slice(lastClose + CLOSE.length);
    } else if (cleaned.includes(OPEN)) {
        cleaned = "";
    }
    cleaned = cleaned.trim();
    const lines = cleaned.split("\n");
    const result = [];
    for (const line of lines) {
        const trimmed = line.replace(/\s+$/g, "").trim();
        if (!trimmed) continue;
        const stripped = trimmed.replace(/^\d+\.\s+/, "");
        result.push(stripped);
    }
    // Strict 1:1 alignment: returning the raw line count lets the caller compare against
    // expectedCount and fall back to the next model on any mismatch, instead of silently
    // merging/splitting lines — which would shift translations away from their timestamps and
    // put dialogue in the wrong context/cue. Never merge or truncate: that breaks subtitle sync.
    return result;
}

module.exports = {
    DEFAULT_GROQ_MODEL,
    GROQ_MODELS,
    breaker,
    buildSystemInstruction,
    getProviders,
    groqApiKey,
    groqModel,
    groqRequestOptions,
    parseRetryAfterMs,
    parseTranslations,
    resolveGroqModel,
    testGroqApiKey,
    translateGroqBatch,
};
