const Anthropic = require('@anthropic-ai/sdk');
const aiConfig = require('../../config/ai');

let anthropic = null;
function getAnthropicClient() {
  if (!anthropic) {
    anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return anthropic;
}

// Tests / demo (AI_PROVIDER=mock) register a handler instead of hitting the real API.
// Signature: (params) => string | Promise<string>  — returns the raw assistant text.
let mockHandler = null;
function setMockHandler(fn) {
  mockHandler = fn;
}
function clearMockHandler() {
  mockHandler = null;
}

function isRetryableError(err) {
  const status = err?.status || err?.response?.status;
  return status === 429 || (status >= 500 && status < 600) || err?.code === 'ETIMEDOUT';
}

// A failure calling Claude itself (bad/missing API key, rate limited, Anthropic outage,
// our own request timeout) — distinct from "this file/text couldn't be parsed into rental
// data". Callers use this to avoid telling the landlord to fix their file when the problem
// is actually on our end.
function isServiceError(err) {
  const status = err?.status || err?.response?.status;
  return status === 401 || status === 403 || status === 429 || (status >= 500 && status < 600) || err?.code === 'ETIMEDOUT';
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('AI request timed out'), { code: 'ETIMEDOUT' })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The model hit max_tokens before finishing — the JSON is cut off mid-value and
// will fail to parse. Not retryable: the same input will truncate the same way
// every time, so retrying just wastes an attempt. Callers (onboardingAiService)
// use err.code to give the landlord an actionable message instead of a raw
// "Unexpected token" JSON parse error.
function throwTruncated() {
  const err = new Error('AI response was cut off — there is too much data for a single request.');
  err.code = 'MAX_TOKENS_TRUNCATED';
  throw err;
}

// The model declined the request (stop_reason "refusal"). Treated like a service
// failure by callers: nothing is acted on, and they fall back or report it.
function throwRefusal(response) {
  const err = new Error('The AI model declined to answer this request.');
  err.code = 'AI_REFUSAL';
  err.category = response?.stop_details?.category || null;
  throw err;
}

/**
 * Single entry point for every Claude call in the app.
 *
 * Per-call options beyond the defaults in config/ai.js:
 *   model           override AI_MODEL for this call
 *   effort          output_config.effort ('low' | 'medium' | 'high' | ...), omitted when unset
 *   refusalFallback opt into server-side refusal fallbacks (beta), so a safety decline
 *                   on the primary model is retried on a fallback model inside the call
 *
 * @returns {Promise<string>} the assistant's text (thinking blocks are skipped)
 */
async function createMessage({
  system, messages, maxTokens = 1024, cachePrompt = true, retries = aiConfig.maxRetries, timeoutMs = aiConfig.timeoutMs,
  model = aiConfig.model, effort = null, refusalFallback = false,
}) {
  if (aiConfig.provider === 'mock') {
    if (!mockHandler) {
      throw new Error('AI_PROVIDER=mock but no mock handler registered. Call aiClient.setMockHandler() first.');
    }
    const result = await mockHandler({ system, messages, maxTokens, model, effort });
    const { text, stopReason } = typeof result === 'string' ? { text: result, stopReason: 'end_turn' } : result;
    if (stopReason === 'max_tokens') throwTruncated();
    if (stopReason === 'refusal') throwRefusal(result);
    return text;
  }

  const client = getAnthropicClient();
  const systemBlocks = typeof system === 'string'
    ? [{ type: 'text', text: system, ...(cachePrompt ? { cache_control: { type: 'ephemeral' } } : {}) }]
    : system;

  const params = {
    model,
    max_tokens: maxTokens,
    system: systemBlocks,
    messages,
    ...(effort ? { output_config: { effort } } : {}),
  };

  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await withTimeout(
        refusalFallback
          ? client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
          : client.messages.create(params),
        timeoutMs,
      );
      if (response.stop_reason === 'refusal') throwRefusal(response);
      if (response.stop_reason === 'max_tokens') throwTruncated();
      // Models that think return thinking blocks before the answer; read the text.
      const text = (response.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
      if (!text) throw new Error('Unexpected AI response shape (no text block)');
      return text;
    } catch (err) {
      lastErr = err;
      if (attempt < retries && isRetryableError(err)) {
        await sleep(2 ** attempt * 300);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

module.exports = { createMessage, setMockHandler, clearMockHandler, isServiceError };
