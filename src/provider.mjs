import { createHmac, randomBytes } from 'node:crypto'
import { LlmError } from '@deepseek-ai/dsh-llm'
import OpenAI from 'openai'
import { AuthError } from './auth.mjs'

const baseURL = 'https://api.openai.com/v1'

// As in DSH's pi-ai adapter, advertise only levels this protocol can send.
// The account catalog also lists Codex modes, e.g. persistent and ultra.
const fixedEfforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

// SIWC's model list uses models[].slug rather than the API-key data[].id contract.
export function catalogOf({ models }) {
  if (!Array.isArray(models)) throw new Error('模型目录无效。')
  return models.filter(m => m?.visibility === 'list' && typeof m.slug === 'string' && m.slug.trim()
    && (!Array.isArray(m.input_modalities) || m.input_modalities.includes('text')))
    .map(m => {
      const levels = m.supported_reasoning_levels ?? m.supported_reasoning_efforts
      const efforts = (Array.isArray(levels) ? levels : [])
        .map(e => typeof e === 'string' ? e : e?.effort)
        .filter((id, i, all) => (id === 'off' || fixedEfforts.has(id)) && all.indexOf(id) === i)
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

// Bind accounting to this login, workspace and exact static prefix. The first
// non-developer message and everything after it are excluded from the key.
function prefixKey(body, task, salt) {
  const identity = task.grant?.identity
  if (!salt || !identity || !task.cacheWorkspace || body.input[0]?.role !== 'developer') return task.cacheKey
  // Match the conversation's cache group without changing the summary request.
  const effort = task.cacheEffort === 'off' ? 'none' : task.cacheEffort
  const scope = [identity, task.cacheWorkspace, body.model, effort ? { effort } : body.reasoning, body.tools]
  for (const item of body.input) {
    if (item.role !== 'developer') break
    scope.push(item)
  }
  return createHmac('sha256', salt).update(JSON.stringify(scope)).digest('hex')
}

export function createProvider({ auth, headers, fetcher = globalThis.fetch }) {
  let lifetime = new AbortController()
  let salt = randomBytes(32)
  let useSessionKey = true
  let catalog, loading

  function reset() {
    lifetime.abort(new AuthError('ChatGPT 登录状态已改变，请检查登录后重新发起任务。'))
    lifetime = new AbortController()
    salt = randomBytes(32)
    useSessionKey = true
    loading = catalog = undefined
  }

  async function authorized(signal, call, task = { grant: {} }) {
    let rejected
    for (;;) {
      const token = await auth.token(signal, rejected, task)
      signal.throwIfAborted()
      if (!token) throw new Error('需要 ChatGPT 登录。')
      // Scoped to one authorized attempt, including its pre-stream fallback.
      const routing = {}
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
            ...(target.endsWith('/responses') && routing.headers),
          }) })
        },
      })
      try { return await call(client, signal, routing) }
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
      if (!catalog?.some(m => m.id === body.model)) throw new LlmError('请重新选择可用模型。', 'UNKNOWN_MODEL')
      if (body.reasoning?.effort !== undefined && !fixedEfforts.has(body.reasoning.effort)) {
        throw new LlmError('当前接口不支持此推理等级，请在模型菜单重新选择。', 'UNSUPPORTED_REASONING_EFFORT')
      }
      const combined = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal
      return authorized(combined, async (client, signal, routing) => {
        const options = { signal, timeout: 300_000 }
        if (body.model !== 'gpt-6.3-astra' || !useSessionKey || !task?.cacheKey) return client.responses.create(body, options)
        // ChatGPT uses session-id for cache routing. Each root keeps a private
        // thread-id, and the adapter supplies only that thread's own history.
        const send = key => {
          routing.headers = { 'session-id': key, ...(key !== task.cacheKey && { 'thread-id': task.cacheKey }) }
          return client.responses.create({ ...body, prompt_cache_key: key }, options)
        }
        const key = prefixKey(body, task, salt)
        try {
          return await send(key)
        } catch (error) {
          signal.throwIfAborted()
          if (error.status !== 400) throw error
          const field = error.param || error.message
          if (key !== task.cacheKey && /\bthread-id\b/.test(field)) {
            salt = undefined
            return send(task.cacheKey)
          }
          if (!/\b(prompt_cache_key|session-id)\b/.test(field)) throw error
          useSessionKey = false
          routing.headers = undefined
          return client.responses.create(body, options)
        }
      }, task)
    },
  }
}
