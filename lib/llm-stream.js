// Streaming OpenAI-compatible chat client.
//
// Large hosted models (NVIDIA NIM: Nemotron, MiniMax, GLM, DeepSeek...) have a long
// time-to-first-token. A non-streaming request waits for the *entire* completion before the
// first byte of the response body, so an app-level idle/total timeout fires even though the
// provider is still actively generating. Streaming (`stream: true`) makes the server flush
// tokens as soon as they are produced, so the connection stays alive and the app receives
// content incrementally — turning "timed out while still processing" into "worked".

const logger = require("./logger");

// Hard ceiling for one chat request, regardless of streaming progress. Guards against a
// pathological model that streams a little then hangs forever.
const DEFAULT_TOTAL_TIMEOUT_MS = 180_000;
// Max gap between any two stream chunks. If the provider goes silent for this long, abort and
// let the caller fall back to the next model. Tuned above typical inter-token latency for big
// models, but short enough that a genuinely dead connection is detected quickly.
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;

const ABORTED = Symbol("aborted");

function envTimeout(name, fallback) {
    const v = Number(process.env[name]);
    return Number.isFinite(v) && v > 0 ? v : fallback;
}

// Build an OpenAI-compatible chat body. Groq reasoning models use max_completion_tokens
// (reasoning tokens count against it) plus optional reasoning controls; every other
// provider keeps the broadly supported max_tokens field.
function buildRequestBody(model, messages, options) {
    const body = {
        model,
        messages,
        temperature: options.temperature ?? 0.2,
        stream: true,
    };

    if (options.maxCompletionTokens) {
        body.max_completion_tokens = options.maxCompletionTokens;
    } else {
        body.max_tokens = options.maxTokens ?? 4000;
    }
    if (options.reasoningEffort) body.reasoning_effort = options.reasoningEffort;
    if (options.reasoningFormat) body.reasoning_format = options.reasoningFormat;
    if (typeof options.includeReasoning === "boolean") body.include_reasoning = options.includeReasoning;

    return body;
}

// Returns a pseudo non-streaming shape so callers (translateChunkWithFallback, probeModel) keep
// working unchanged: { response: { ok, status, statusText }, data: { choices:[{message:{content}}], error } }.
async function streamChatCompletion({ endpoint, apiKey, model, messages, options = {} }) {
    const totalMs = envTimeout("LLM_TOTAL_TIMEOUT_MS", DEFAULT_TOTAL_TIMEOUT_MS);
    const idleMs = envTimeout("LLM_IDLE_TIMEOUT_MS", DEFAULT_IDLE_TIMEOUT_MS);

    const controller = new AbortController();
    const timers = {};

    // Resolve (rather than reject) on abort so a stream that never produces bytes can be
    // raced against it without creating an unhandled rejection when the read wins.
    let aborted = false;
    let resolveAbort;
    const abortPromise = new Promise((resolve) => {
        resolveAbort = resolve;
    });
    controller.signal.addEventListener("abort", () => {
        aborted = true;
        resolveAbort();
    });

    const armIdle = () => {
        clearTimeout(timers.idle);
        timers.idle = setTimeout(() => {
            logger.warn("llm stream idle timeout, aborting", { model, idleMs });
            controller.abort();
        }, idleMs);
    };
    timers.total = setTimeout(() => {
        logger.warn("llm stream total timeout, aborting", { model, totalMs });
        controller.abort();
    }, totalMs);
    armIdle();

    let response;
    try {
        response = await fetch(endpoint, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${apiKey}`,
                Accept: "text/event-stream",
            },
            body: JSON.stringify(buildRequestBody(model, messages, options)),
            signal: controller.signal,
        });
    } catch (error) {
        clearTimeout(timers.total);
        clearTimeout(timers.idle);
        throw error;
    }

    if (!response.ok) {
        // Error responses are regular JSON, not a stream. Read + return so the caller can
        // classify (429/401/403...). Cancel timers.
        clearTimeout(timers.total);
        clearTimeout(timers.idle);
        const data = await response.json().catch(() => ({}));
        return { response: { ok: false, status: response.status, statusText: response.statusText }, data };
    }

    if (!response.body) {
        // No stream to consume (some proxies buffer). Fall back to buffered JSON.
        clearTimeout(timers.total);
        clearTimeout(timers.idle);
        const data = await response.json().catch(() => ({}));
        return { response: { ok: true, status: 200, statusText: response.statusText }, data };
    }

    let content;
    try {
        content = await consumeStream(response.body, armIdle, abortPromise, () => aborted);
    } finally {
        clearTimeout(timers.total);
        clearTimeout(timers.idle);
    }

    return {
        response: { ok: true, status: 200, statusText: response.statusText },
        data: { choices: [{ message: { content } }] },
    };
}

// Parse an SSE byte stream into concatenated delta.content. Resets the idle timer on every
// received chunk so a slow-but-live stream is never aborted. Races each read against an abort
// promise so a stream that produces no bytes is broken by the idle/total timeout.
async function consumeStream(body, onChunk, abortPromise, isAborted = () => false) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";

    try {
        while (true) {
            const result = await Promise.race([reader.read(), abortPromise.then(() => ABORTED)]);
            if (result === ABORTED || isAborted()) {
                throw new Error("llm stream aborted (idle/total timeout or dead connection)");
            }
            const { value, done } = result;
            if (done) break;
            onChunk(); // any data => connection is alive
            buffer += decoder.decode(value, { stream: true });

            let nl;
            while ((nl = buffer.indexOf("\n")) !== -1) {
                const rawLine = buffer.slice(0, nl);
                buffer = buffer.slice(nl + 1);
                const line = rawLine.trim();
                if (!line) continue;
                if (!line.startsWith("data:")) continue;
                const payload = line.slice(5).trim();
                if (payload === "[DONE]") {
                    return content;
                }
                try {
                    const json = JSON.parse(payload);
                    const delta = json.choices?.[0]?.delta?.content;
                    if (delta) content += delta;
                } catch {
                    // Keep-alive comment or partial JSON across chunks; ignore and continue.
                }
            }
        }
    } finally {
        // Cancel first so a read() still pending at abort/timeout is settled; releasing a
        // locked reader with an outstanding read would otherwise throw.
        try {
            await reader.cancel?.();
        } catch {
            // Stream already closed.
        }
        try {
            reader.releaseLock?.();
        } catch {
            // Reader already released.
        }
    }
    return content;
}

module.exports = {
    buildRequestBody,
    consumeStream,
    streamChatCompletion,
};
