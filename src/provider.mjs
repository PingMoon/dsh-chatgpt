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
  let useBreakpoint = true
  let useSessionKey = true
  let catalog, loading

  function reset() {
    lifetime.abort(new AuthError('ChatGPT 登录状态已改变，请检查登录后重新发起任务。'))
    lifetime = new AbortController()
    useBreakpoint = true
    useSessionKey = true
    loading = catalog = undefined
  }

  async function authorized(signal, call, task = { grant: {} }) {
    let rejected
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
          const session = task.cacheKey && target.endsWith('/responses') &&
            new Headers(init.headers).get('session-id') === task.cacheKey
          return fetcher(url, { ...init, redirect: 'error', headers: new Headers({
            ...headers, authorization: 'Bearer ' + token, 'content-type': 'application/json', accept,
            ...(session && { 'session-id': task.cacheKey }),
          }) })
        },
      })
      try { return await call(client, signal) }
      catch (error) {
        signal.throwIfAborted()
        // Only credential renewal belongs here. DSH owns retries for transient opens.
        if (error.status === 401 && !rejected) rejected = token
        else throw error
      }
    }
  }

  async function refresh() {
    const { signal } = lifetime
    loading ??= (async () => {
      const account = await auth.status()
      signal.throwIfAborted()
      if (account.state !== 'connected') {
        catalog = undefined
        return []
      }
      const result = await authorized(signal, (client, signal) =>
        client.get('/models', { signal, timeout: 20_000, maxRetries: 1 }))
      signal.throwIfAborted()
      catalog = catalogOf(result)
      return catalog
    })().finally(() => { if (!signal.aborted) loading = undefined })
    return loading
  }

  return {
    reset, refresh,
    async models() { return catalog ?? refresh() },
    count: () => catalog?.length ?? 0,
    stream(body, signal, task) {
      if (!catalog?.some(m => m.id === body.model)) throw new Error('请重新选择可用模型。')
      const combined = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal
      return authorized(combined, async (client, signal) => {
        const options = { signal, timeout: 300_000 }
        if (body.model !== 'gpt-6.3-astra') return client.responses.create(body, options)
        const [first, ...rest] = body.input
        const cacheKey = useSessionKey && task?.cacheKey
        const mark = useBreakpoint && first?.role === 'developer' &&
          typeof first.content === 'string' && first.content.length >= 4096
        if (!cacheKey && !mark) return client.responses.create(body, options)
        // Match DSH's OpenAI session affinity without sending the local session ID.
        const hinted = { ...body }
        if (cacheKey) hinted.prompt_cache_key = cacheKey
        if (mark) {
          const content = [{ type: 'input_text', text: first.content, prompt_cache_breakpoint: { mode: 'explicit' } }]
          hinted.input = [{ ...first, content }, ...rest]
        }
        try {
          return await client.responses.create(hinted, cacheKey
            ? { ...options, headers: { 'session-id': cacheKey } } : options)
        } catch (error) {
          signal.throwIfAborted()
          if (error.status !== 400) throw error
          const field = error.param || error.message
          const rejectedMarker = error.param === 'input' &&
            /\b(?:unsupported|unknown|unrecognized) (?:parameter|field)\b[^\n]*\bprompt_cache_breakpoint\b/i.test(error.message)
          if (cacheKey && /\b(prompt_cache_key|session-id)\b/.test(field)) useSessionKey = false
          else if (mark && (rejectedMarker || /\bprompt_cache_breakpoint\b/.test(field))) useBreakpoint = false
          else throw error
          return client.responses.create(body, options)
        }
      }, task)
    },
  }
}
