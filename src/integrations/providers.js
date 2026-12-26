import { logger } from '../utils/logger.js'
import { memoryStore } from '../database/memory_store.js'

const log = logger.child({ component: 'ModelProviders' })
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504])

class ProviderRequestError extends Error {
  constructor(message, { status = null, retryAfterMs = 0 } = {}) {
    super(message)
    this.name = 'ProviderRequestError'
    this.status = status
    this.retryAfterMs = retryAfterMs
  }
}

function retryDelay(response, attempt) {
  if (response?.status === 429) {
    const header = Number(response.headers?.get?.('retry-after'))
    if (Number.isFinite(header) && header > 0) return Math.min(header * 1000, 2_000)
  }
  return Math.min(250 * (attempt + 1), 1_000)
}

async function requestJson(url, options, { timeoutMs = 10_000, retries = 1 } = {}) {
  let lastError
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let response
    try {
      response = await fetch(url, { ...options, signal: controller.signal })
      let body
      try {
        body = await response.json()
      } catch {
        body = null
      }
      if (!response.ok) {
        const detail = body?.error?.message ?? body?.error ?? response.statusText ?? 'provider request failed'
        throw new ProviderRequestError(`${response.status}: ${detail}`, {
          status: response.status,
          retryAfterMs: retryDelay(response, attempt),
        })
      }
      if (body == null) throw new ProviderRequestError('Provider returned invalid JSON')
      return body
    } catch (error) {
      lastError = controller.signal.aborted
        ? new Error(`Model request timed out after ${timeoutMs}ms`)
        : error
      const retryable = !(error instanceof ProviderRequestError)
        || RETRYABLE_STATUSES.has(error.status)
      if (!retryable || attempt >= retries) break
      const delay = error.retryAfterMs ?? retryDelay(response, attempt)
      await new Promise((resolve) => setTimeout(resolve, delay))
    } finally {
      clearTimeout(timer)
    }
  }
  throw lastError
}

export function createProviderCandidates(settings) {
  const order = settings.provider === 'auto' ? settings.providerOrder : [settings.provider]
  return order.map((provider) => ({
    provider,
    apiKey: provider === 'openrouter'
      ? settings.openRouterApiKey
      : provider === 'groq'
        ? settings.groqApiKey
        : provider === 'google'
          ? settings.googleApiKey
          : provider === 'huggingface'
            ? settings.huggingFaceApiKey
            : undefined,
    model: provider === 'openrouter'
      ? settings.openRouterModel
      : provider === 'groq'
        ? settings.groqModel
        : provider === 'google'
          ? settings.googleModel
          : provider === 'ollama'
            ? settings.ollamaModel
            : settings.huggingFaceModel,
    baseUrl: settings.ollamaBaseUrl,
  }))
}

export async function askModel({
  provider = 'openrouter',
  apiKey,
  model,
  prompt,
  baseUrl,
  timeoutMs = 10_000,
  retries = 1,
  maxTokens = 128,
  structuredJson = false,
}) {
  const startedAt = Date.now()
  const record = (status, usage = null, error = null) => memoryStore.recordModelCall({
    provider,
    model,
    status,
    latencyMs: Date.now() - startedAt,
    usage,
    error,
  })

  try {
    const systemMessage = 'You are Commander, the Minecraft AI squad coordinator. Do not claim physical actions occurred without verified game state.'
    const messages = [
      { role: 'system', content: systemMessage },
      { role: 'user', content: prompt },
    ]
    const requestOptions = { timeoutMs, retries }
    let body

    if (provider === 'google') {
      body = await requestJson(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemMessage }] },
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: maxTokens, temperature: 0.3, responseMimeType: structuredJson ? 'application/json' : undefined },
        }),
      }, requestOptions)
      const text = body.candidates?.[0]?.content?.parts?.map((part) => part.text ?? '').join('') ?? ''
      record('completed', body.usageMetadata ?? null)
      return { text: text.trim(), provider, model, usage: body.usageMetadata ?? null }
    }

    if (provider === 'ollama') {
      body = await requestJson(`${(baseUrl ?? 'http://localhost:11434').replace(/\/$/, '')}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages,
          stream: false,
          format: structuredJson ? 'json' : undefined,
          options: { temperature: 0.3, num_predict: maxTokens },
        }),
      }, requestOptions)
      const usage = body.prompt_eval_count != null
        ? { inputTokens: body.prompt_eval_count, outputTokens: body.eval_count ?? 0 }
        : null
      record('completed', usage)
      return { text: body.message?.content?.trim() ?? '', provider, model, usage }
    }

    if (provider === 'huggingface') {
      body = await requestJson(`https://api-inference.huggingface.co/models/${model}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ inputs: prompt, parameters: { max_new_tokens: maxTokens, return_full_text: false } }),
      }, requestOptions)
      const text = Array.isArray(body) ? body[0]?.generated_text : body.generated_text
      record('completed')
      return { text: text?.trim() ?? '', provider, model, usage: null }
    }

    const endpoint = provider === 'groq'
      ? 'https://api.groq.com/openai/v1/chat/completions'
      : 'https://openrouter.ai/api/v1/chat/completions'
    body = await requestJson(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...(provider === 'openrouter' ? { 'HTTP-Referer': 'http://localhost', 'X-Title': 'Minecraft AI Squad' } : {}),
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.3,
        max_tokens: maxTokens,
        ...(structuredJson ? { response_format: { type: 'json_object' } } : {}),
      }),
    }, requestOptions)
    log.debug({ provider, model }, 'Model request completed')
    record('completed', body.usage ?? null)
    return { text: body.choices?.[0]?.message?.content?.trim() ?? '', provider, model, usage: body.usage ?? null }
  } catch (error) {
    record('failed', null, error.message)
    throw error
  }
}

export async function askModelWithFallback({
  providers,
  prompt,
  timeoutMs = 10_000,
  retries = 1,
  maxTokens = 128,
  structuredJson = false,
}) {
  const failures = []
  for (const candidate of providers) {
    if (!candidate?.apiKey && candidate.provider !== 'ollama') continue
    try {
      return await askModel({ ...candidate, prompt, timeoutMs, retries, maxTokens, structuredJson })
    } catch (error) {
      failures.push(`${candidate.provider}: ${error.message}`)
      log.warn({ provider: candidate.provider, err: error.message }, 'Model provider failed; trying fallback')
    }
  }
  throw new Error(`All configured model providers failed: ${failures.join(' | ') || 'none configured'}`)
}
