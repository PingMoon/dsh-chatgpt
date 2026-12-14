import { setTimeout as delay } from 'node:timers/promises'
import OpenAI from 'openai'
import { AuthError } from './auth.mjs'

const baseURL = 'https://api.openai.com/v1'

// SIWC's model list uses models[].slug rather than the API-key data[].id contract.
export function catalogOf({ models }) {
  if (!Array.isArray(models)) throw new Error('模型目录无效。')
  return models.filter(m => m?.visibility === 'list' && typeof m.slug === 'string' && m.slug.trim()
    && (!Array.isArray(m.input_modalities) || m.input_modalities.includes('text')))
    .map(m => {
      const levels = m.supported_reasoning_levels ?? m.supported_reasoning_efforts
      const efforts = (Array.isArray(levels) ? levels : [])
        .map(e => typeof e === 'string' ? e : e?.effort)
        .filter((id, i, all) => typeof id === 'string' && id && all.indexOf(id) === i)
        .map(id => ({ id, name: id === 'none' ? '关闭' : id }))
      const preferred = m.default_reasoning_level ?? m.default_reasoning_effort
      const hasDefault = efforts.some(e => e.id === preferred)
      return {
        id: m.slug, name: m.display_name || m.slug,
        inputModalities: m.input_modalities?.includes('image') ? ['text', 'image'] : ['text'],
        ...(Number.isSafeInteger(m.context_window) && m.context_window > 0 &&
          { context: { contextWindow: m.context_window } }),
        ...(efforts.length && { reasoning: { efforts, ...(hasDefault && { defaultEffort: preferred }) } }),
      }
    })
}

export function createProvider({ auth, headers, fetcher = globalThis.fetch }) {
  let lifetime = new AbortController()
  let catalog, loading

  function reset() {
    lifetime.abort(new AuthError('ChatGPT 登录状态已改变，请检查登录后重新发起任务。'))
    lifetime = new AbortController()
    loading = catalog = undefined
  }

  async function authorized(signal, call, task = { grant: {} }) {
    let rejected, retried = false
    for (;;) {
      const token = await auth.token(signal, rejected, task)
      signal.throwIfAborted()
      if (!token) throw new Error('需要 ChatGPT 登录。')
      const client = new OpenAI({
        baseURL, apiKey: token, project: null, organization: null, adminAPIKey: null,
        defaultHeaders: headers, maxRetries: 0, logLevel: 'off',
        // Do not inherit Authorization or extra headers from OPENAI_CUSTOM_HEADERS.
        fetch: (url, init) => {
          const target = String(url)
          if (target !== baseURL + '/models' && target !== baseURL + '/responses') {
            throw new Error('不允许的请求目标。')
          }
          const accept = target.endsWith('/responses') ? 'text/event-stream' : 'application/json'
          return fetcher(url, { ...init, redirect: 'error', headers: new Headers({
            ...headers, authorization: 'Bearer ' + token, 'content-type': 'application/json', accept,
          }) })
        },
      })
      try { return await call(client, signal) }
      catch (error) {
        signal.throwIfAborted()
        // Only opening the request can be retried here. Never replay a live stream.
        const code = error.cause?.cause?.code ?? error.cause?.code
        if (!retried && error instanceof OpenAI.APIConnectionError &&
            ['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE'].includes(code)) {
          retried = true
          await delay(450, undefined, { signal })
        } else if (error.status === 401 && !rejected) rejected = token
        else throw error
      }
    }
  }

  async function models() {
    if (catalog) return catalog
    const { signal } = lifetime
    loading ??= (async () => {
      if ((await auth.status()).state !== 'connected') return []
      const result = await authorized(signal, (client, signal) =>
        client.get('/models', { signal, timeout: 20_000 }))
      signal.throwIfAborted()
      catalog = catalogOf(result)
      return catalog
    })().finally(() => { if (!signal.aborted) loading = undefined })
    return loading
  }

  return {
    reset, models,
    count: () => catalog?.length ?? 0,
    async refresh() {
      catalog = undefined
      return models()
    },
    stream(body, signal, task) {
      if (!catalog?.some(m => m.id === body.model)) throw new Error('请重新选择可用模型。')
      const combined = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal
      return authorized(combined, (client, signal) =>
        client.responses.create(body, { signal, timeout: 300_000 }), task)
    },
  }
}
