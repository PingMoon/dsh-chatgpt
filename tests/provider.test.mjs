import assert from 'node:assert/strict'
import test from 'node:test'
import { attributionHeaders, BlockAssembler, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { ChatGPTAdapter } from '../src/adapter.mjs'
import { createProvider } from '../src/provider.mjs'
import { createTurnGuard } from '../src/turns.mjs'

const route = { provider: 'liu-chatgpt', model: 'test-text' }
const catalog = { models: [
  { slug: 'test-text', visibility: 'list', context_window: 12000, input_modalities: ['text', 'image'],
    supported_reasoning_levels: ['low', { effort: 'high' }, 'high'], default_reasoning_level: 'high' },
  { slug: 'test-hidden', visibility: 'hide' },
  { slug: 'test-audio', visibility: 'list', input_modalities: ['audio'] },
] }
const user = { role: 'user', content: [{ type: 'text', text: 'Read' }] }
const unauthorized = () => Response.json({ error: { message: 'PRIVATE' } }, { status: 401 })
const completed = item => new Response('event: response.completed\ndata: ' + JSON.stringify({
  type: 'response.completed', response: { status: 'completed', output: [item] },
}) + '\n\n', { headers: { 'content-type': 'text/event-stream' } })

// Only the SDK's fetch boundary is replaced. No account, DSH profile or network is needed.
function setup(reply, token = 'fixture-grant', discover = () => Response.json(catalog)) {
  const requests = []
  const rejected = []
  const auth = {
    status: async () => ({ state: 'connected' }),
    async token(_signal, previous) {
      if (previous) {
        rejected.push(previous)
        token = 'fixture-refreshed'
      }
      return token
    },
  }
  const provider = createProvider({ auth, headers: attributionHeaders(), async fetcher(url, init) {
    const request = { url: String(url), ...init, headers: new Headers(init.headers),
      body: init.body ? JSON.parse(init.body) : undefined }
    requests.push(request)
    return request.url.endsWith('/models') ? discover() : reply(request)
  } })
  const adapter = new ChatGPTAdapter({ ...provider, allow() {} })
  async function run(options = {}) {
    const assembler = new BlockAssembler()
    for await (const chunk of adapter.stream({ ...route, messages: [user], ...options })) assembler.push(chunk)
    return assembler
  }
  return { provider, adapter, requests, rejected, run }
}

test('SIWC catalog filters invisible and non-text models, shares discovery and denies unknown models', async () => {
  const { adapter, provider, requests, run } = setup()
  const [list, selected] = await Promise.all([adapter.listModels(), adapter.resolveModel(route.provider, route.model)])
  assert.deepEqual(list.map(m => m.id), [route.model])
  assert.equal(selected.provider, route.provider)
  assert.deepEqual(selected.inputModalities, ['text', 'image'])
  assert.equal(selected.context.contextWindow, 12000)
  assert.deepEqual(selected.reasoning.efforts.map(e => e.id), ['low', 'high'])
  assert.equal(selected.reasoning.defaultEffort, 'high')
  await assert.rejects(run({ model: 'test-hidden' }))
  provider.reset()
  await assert.rejects(run())
  assert.equal(requests.length, 1)
})

test('only supported fixed efforts are selectable, including after a catalog refresh', async () => {
  const model = 'gpt-6.3-astra'
  const fixed = ['low', 'medium', 'high', 'xhigh', 'max']
  let levels = { supported_reasoning_levels: [...fixed, { effort: 'ultra' }, 'persistent', 'future-mode'],
    default_reasoning_level: 'persistent' }
  const client = setup(() => completed({ type: 'message', content: [{ text: 'OK' }] }), 'fixture',
    () => Response.json({ models: [{ slug: model, visibility: 'list', ...levels }] }))
  const [info] = await client.adapter.listModels()
  assert.deepEqual(info.reasoning.efforts.map(e => e.id), fixed)
  assert.equal(info.reasoning.defaultEffort, undefined)
  for (const reasoningEffort of ['persistent', 'ultra', 'future-mode']) {
    await assert.rejects(client.run({ model, reasoningEffort }), { code: 'UNSUPPORTED_REASONING_EFFORT' })
  }
  assert.equal(client.requests.length, 1)
  for (const reasoningEffort of fixed) await client.run({ model, reasoningEffort })
  assert.deepEqual(client.requests.slice(1).map(r => r.body.reasoning.effort), fixed)
  levels = { supported_reasoning_efforts: ['persistent', 'medium', 'ultra'], default_reasoning_effort: 'medium' }
  const [updated] = await client.provider.refresh()
  assert.deepEqual(updated.reasoning.efforts.map(e => e.id), ['medium'])
  assert.equal(updated.reasoning.defaultEffort, 'medium')
  levels = { supported_reasoning_efforts: ['ultra', 'persistent'] }
  assert.equal((await client.provider.refresh())[0].reasoning, undefined)
})

test('rejected parameters use DSH failure codes and safe HTTP status, never raw request details', async () => {
  for (const [status, param, code] of [
    [400, 'reasoning.effort', 'UNSUPPORTED_REASONING_EFFORT'],
    [400, 'SECRET_PARAM', 'INVALID_REQUEST'], [413, 'input', 'INVALID_REQUEST'], [422, 'tools', 'INVALID_REQUEST'],
  ]) {
    const client = setup(() => Response.json({ error: {
      type: 'invalid_request_error', code: 'invalid_value', param, message: 'SECRET_BODY',
    } }, { status, headers: { 'x-request-id': 'SECRET_HEADER' } }))
    await client.adapter.listModels()
    await assert.rejects(client.run({ reasoningEffort: 'high' }), e => {
      assert.equal(e.code, code)
      assert.equal(e.failure.status, status)
      assert.doesNotMatch(JSON.stringify(e.failure), /SECRET|检查连接和账号/)
      assert.equal(e.cause, undefined)
      return true
    })
    assert.equal(client.requests.length, 2)
  }
})

test('SDK requests use only the SIWC grant, even with ambient OpenAI credentials and headers', async t => {
  const original = process.env
  t.after(() => { process.env = original })
  process.env = { OPENAI_API_KEY: 'sk-fixture', OPENAI_BASE_URL: 'https://example.invalid/v1',
    OPENAI_CUSTOM_HEADERS: 'Authorization: Bearer sk-ambient\nX-Ambient: private' }
  const missing = setup(undefined, null)
  await assert.rejects(missing.adapter.listModels())
  assert.equal(missing.requests.length, 0)
  const { adapter, requests, run } = setup(() => unauthorized())
  await adapter.listModels()
  await assert.rejects(run(), err => err.code === 'AUTH' && !err.message.includes('PRIVATE'))
  assert.deepEqual(requests.map(r => r.url), ['models', 'responses', 'responses'].map(p => 'https://api.openai.com/v1/' + p))
  assert.deepEqual(requests.map(r => r.headers.get('authorization')),
    ['Bearer fixture-grant', 'Bearer fixture-grant', 'Bearer fixture-refreshed'])
  for (const { headers, redirect } of requests) {
    assert.equal(redirect, 'error')
    assert.equal(headers.has('x-ambient'), false)
    assert.equal(headers.get('user-agent'), attributionHeaders()['user-agent'])
  }
})

test('SDK 401 refresh and two-turn tool replay preserve request, function alias, and call ID', async () => {
  let attempt = 0
  const { adapter, requests, rejected, run } = setup(({ body }) => {
    if (++attempt === 1) return unauthorized()
    if (attempt === 2) return completed({ type: 'function_call', namespace: 'dsh',
      name: body.tools[0].tools[0].name, id: 'fc_1', call_id: 'call_1', arguments: '{}' })
    return completed({ type: 'message', content: [{ type: 'output_text', text: 'OK' }] })
  })
  await adapter.listModels()
  const tools = [{ name: 'mcp.local.read', description: 'Read', parameters: { type: 'object', properties: {} } }]
  const first = await run({ tools })
  assert.deepEqual(rejected, ['fixture-grant'])
  assert.deepEqual(requests[1].body, requests[2].body)
  assert.equal(first.blocks()[0].name, tools[0].name)
  const assistant = first.message({ ...route, replayState: first.replayState })
  const result = createToolResultMessage({ callId: first.blocks()[0].id, content: [{ type: 'text', text: 'file' }], isError: false })
  const second = await run({ messages: [user, assistant, result], tools })
  const body = requests[3].body
  assert.equal(body.input[1].name, body.tools[0].tools[0].name)
  assert.equal(body.input[1].id, 'fc_1')
  assert.deepEqual(body.input[2], { type: 'function_call_output', call_id: 'call_1', output: 'file' })
  assert.equal(second.blocks()[0].text, 'OK')
})

test('a DSH cancellation reaches the pending SDK request without retry', { timeout: 2000 }, async () => {
  const controller = new AbortController()
  const { adapter, requests, run } = setup(({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    controller.abort()
  }))
  await adapter.listModels()
  await assert.rejects(run({ signal: controller.signal }), { code: 'ABORTED' })
  assert.equal(requests.length, 2)
  assert.equal(requests[1].signal.aborted, true)
})

test('long Astra instructions use the unmodified input and default implicit caching', async () => {
  const model = 'gpt-6.3-astra'
  const system = 'Stable context. '.repeat(650)
  const discover = () => Response.json({ models: [{ slug: model, visibility: 'list' }] })
  const client = setup(() => completed({ type: 'message', content: [{ text: 'OK' }] }), 'fixture', discover)
  await client.adapter.listModels()
  await client.run({ model, system })
  const body = client.requests[1].body
  assert.deepEqual(body.input[0], { role: 'developer', content: system })
  assert.deepEqual(body.input[1], { role: 'user', content: 'Read' })
  assert.ok(!body.prompt_cache_options && !body.prompt_cache_retention && !body.prompt_cache_key && !body.store)
})

test('only related Astra streams carry the opaque key, including retries, without changing model input', async () => {
  const model = 'gpt-6.3-astra', cacheKey = 'e08cea03-29e9-4077-86d2-dd580536bd82'
  const discover = () => Response.json({ models: [{ slug: model, visibility: 'list' }, catalog.models[0]] })
  let calls = 0
  const client = setup(() => ++calls === 1 ? unauthorized()
    : completed({ type: 'message', content: [{ text: 'OK' }] }), 'fixture', discover)
  await client.adapter.listModels()
  client.adapter.provider.allow = ({ purpose }) => purpose ? {} : { cacheKey }
  const options = { model, system: 'Unchanged. '.repeat(500), reasoningEffort: 'high' }
  await client.run(options)
  await client.run({ ...options, purpose: 'auto-review' })
  await client.run({ ...options, model: route.model })
  const [models, first, retry, review, other] = client.requests
  assert.equal(models.headers.has('session-id'), false)
  assert.ok(!other.headers.has('session-id') && !other.body.prompt_cache_key)
  assert.equal(other.body.input[0].content, options.system)
  assert.equal(review.headers.has('session-id'), false)
  for (const r of [first, retry]) {
    assert.equal(r.headers.get('session-id'), cacheKey)
    assert.deepEqual(r.body, { ...review.body, prompt_cache_key: cacheKey })
  }
})

test('parallel Astra threads reuse only matching cache routes and keep their own inputs', async () => {
  const model = 'gpt-6.3-astra'
  const discover = () => Response.json({ models: [{ slug: model, visibility: 'list' }] })
  const client = setup(() => completed({ type: 'message', content: [{ text: 'OK' }] }), 'fixture', discover)
  await client.adapter.listModels()
  const opts = { model, reasoningEffort: 'high', system: 'Stable developer text. '.repeat(250) }
  const task = { cacheWorkspace: '/workspace', grant: { identity: 'login-one' } }
  client.adapter.provider.allow = ({ sessionId }) => ({ ...task, cacheKey: sessionId })
  const send = (sessionId, options) => client.run({ ...opts, sessionId,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Private ' + sessionId }] }], ...options })
  await Promise.all([send('a'), send('b')])
  const requests = client.requests.slice(1)
  const route = requests[0].body.prompt_cache_key
  assert.match(route, /^[0-9a-f]{64}$/)
  assert.deepEqual(requests.map(r => r.headers.get('thread-id')).sort(), ['a', 'b'])
  for (const { headers, body } of requests) {
    assert.equal(headers.get('session-id'), route)
    assert.equal(body.prompt_cache_key, route)
    assert.deepEqual(body.input, [{ role: 'developer', content: opts.system },
      { role: 'user', content: 'Private ' + headers.get('thread-id') }])
    assert.equal(body.store, false)
    assert.ok(!('previous_response_id' in body || 'conversation' in body))
  }
  for (const [options, override] of [
    [{}, { cacheWorkspace: '/elsewhere' }], [{}, { grant: { identity: 'login-two' } }],
    [{ system: opts.system + 'changed' }], [{ reasoningEffort: 'medium' }],
    [{ tools: [{ name: 'read', description: 'Read', parameters: { type: 'object' } }] }],
  ]) {
    client.adapter.provider.allow = () => ({ ...task, cacheKey: 'a', ...override })
    await send('a', options)
    const fresh = client.requests.at(-1)
    assert.notEqual(fresh.body.prompt_cache_key, route)
    assert.equal(fresh.headers.get('thread-id'), 'a')
  }
  for (const override of [{ grant: {} }, { cacheWorkspace: undefined }]) {
    client.adapter.provider.allow = () => ({ ...task, cacheKey: 'a', ...override })
    await send('a')
    assert.equal(client.requests.at(-1).body.prompt_cache_key, 'a')
    assert.equal(client.requests.at(-1).headers.has('thread-id'), false)
  }
  client.adapter.provider.allow = () => ({ ...task, cacheKey: 'a' })
  await send('a', { system: '' })
  assert.equal(client.requests.at(-1).body.prompt_cache_key, 'a')
  client.provider.reset()
  await client.adapter.listModels()
  await send('a')
  assert.notEqual(client.requests.at(-1).body.prompt_cache_key, route)
})

test('manual and automatic summaries use the active Astra route but keep their own effort and input', async () => {
  const model = 'gpt-6.3-astra', config = { provider: route.provider, model, reasoningEffort: 'high' }
  const discover = () => Response.json({ models: [{ slug: model, visibility: 'list' }] })
  const client = setup(() => completed({ type: 'message', content: [{ text: 'OK' }] }), 'fixture', discover)
  const events = {}, sessions = new Map()
  const directory = { get: () => '/work', host: () => undefined }
  const allow = createTurnGuard({ sessions, on(key, f) { events[key] = f },
    get: key => key === 'workingDirectory' ? directory : undefined })
  client.adapter.provider.allow = options => {
    const task = allow(options)
    task.grant.identity = 'test-login'
    return task
  }
  await client.adapter.listModels()
  const threads = new Set(), groups = new Set()
  for (const id of ['manual', 'automatic']) {
    const session = { id, header: { cwd: '/work', isSeeded: false }, requestHeader: () => ({ config }) }
    sessions.set(id, session)
    const event = (type, data = {}) => events['session/event'](session, { type, data })
    const message = { ...user, source: { kind: 'user', rpcId: id }, content: [{ type: 'text', text: id }] }
    const signal = new AbortController().signal
    events['agent/pre-step']({ agent: { session }, messages: [message], signal, step: 1 }, () => {})
    const options = { ...config, system: 'Stable instructions', sessionId: id, messages: [message], signal }
    await client.run(options)
    const main = client.requests.at(-1)
    if (id === 'manual') {
      event('turn/end')
      event('command/run', { name: 'compact', source: message.source, commandId: id })
    }
    event('compaction/start', id === 'manual' ? { sourceCommandId: id } : {})
    const summary = { ...options, purpose: 'compaction', signal: new AbortController().signal,
      reasoningEffort: 'medium', messages: [message, user] }
    await client.run(summary)
    const request = client.requests.at(-1)
    assert.match(request.body.prompt_cache_key, /^[0-9a-f]{64}$/)
    assert.deepEqual(request.body, { ...main.body, reasoning: { effort: 'medium' },
      input: [...main.body.input, { role: 'user', content: 'Read' }] })
    for (const name of ['session-id', 'thread-id']) assert.equal(request.headers.get(name), main.headers.get(name))
    groups.add(request.body.prompt_cache_key)
    threads.add(request.headers.get('thread-id'))
    directory.host = () => ({ id: 'remote' })
    await client.run(summary)
    const detached = client.requests.at(-1)
    assert.equal(detached.body.prompt_cache_key, main.headers.get('thread-id'))
    assert.equal(detached.headers.has('thread-id'), false)
    directory.host = () => undefined
    session.requestHeader = () => ({ config: { ...config, provider: 'different' } })
    await client.run(summary)
    assert.equal(client.requests.at(-1).body.prompt_cache_key, undefined)
    event('compaction/end')
    await assert.rejects(client.run(summary), { code: 'UNSUPPORTED_OPTION' })
  }
  assert.equal(threads.size, 2)
  assert.equal(groups.size, 1)
})

test('a rejected thread header restores per-session caching without replaying ordinary errors', async () => {
  const model = 'gpt-6.3-astra', system = 'Stable instructions'
  const discover = () => Response.json({ models: [{ slug: model, visibility: 'list' }] })
  const client = setup(({ headers }) => headers.has('thread-id')
    ? Response.json({ error: { param: 'thread-id', message: 'unsupported' } }, { status: 400 })
    : completed({ type: 'message', content: [{ text: 'OK' }] }), 'fixture', discover)
  await client.adapter.listModels()
  client.adapter.provider.allow = ({ sessionId }) => ({
    cacheKey: sessionId, cacheWorkspace: '/workspace', grant: { identity: 'login' },
  })
  await client.run({ model, system, sessionId: 'a' })
  await client.run({ model, system, sessionId: 'b' })
  const [, first, retry, next] = client.requests
  assert.equal(client.requests.length, 4)
  assert.equal(first.headers.get('thread-id'), 'a')
  for (const [request, key] of [[retry, 'a'], [next, 'b']]) {
    assert.equal(request.headers.has('thread-id'), false)
    assert.equal(request.headers.get('session-id'), key)
    assert.deepEqual(request.body, { ...first.body, prompt_cache_key: key })
  }
})

test('unsupported cache key retries once without optional hints, but ordinary 400s are never replayed', async () => {
  const model = 'gpt-6.3-astra', cacheKey = '5d84efbb-b095-4e0b-a016-7a663ebb943d'
  const discover = () => Response.json({ models: [{ slug: model, visibility: 'list' }] })
  const error = param => Response.json({ error: { param, message: 'unsupported' } }, { status: 400 })
  for (const param of ['prompt_cache_key', 'session-id', 'input']) {
    const client = setup(({ body }) => body.prompt_cache_key ? error(param)
      : completed({ type: 'message', content: [{ text: 'OK' }] }), 'fixture', discover)
    await client.adapter.listModels()
    client.adapter.provider.allow = () => ({ cacheKey })
    const options = { model, system: 'Long context. '.repeat(500) }
    if (param === 'input') {
      await assert.rejects(client.run(options))
      assert.equal(client.requests.length, 2)
      continue
    }
    await client.run(options)
    await client.run(options)
    assert.equal(client.requests.length, 4)
    for (const { headers, body } of client.requests.slice(2)) {
      assert.ok(!headers.has('session-id') && !body.prompt_cache_key)
      assert.equal(body.store, false)
    }
    assert.equal(client.requests[2].body.input[0].content, options.system)
    client.provider.reset()
    await client.adapter.listModels()
    await client.run(options)
    assert.equal(client.requests.length, 7)
    assert.equal(client.requests[5].body.prompt_cache_key, cacheKey)
    assert.equal(client.requests[5].headers.get('session-id'), cacheKey)
    assert.equal(client.requests[6].body.prompt_cache_key, undefined)
  }
})

test('the first two Astra steps keep the same session key even on routes rejecting explicit breakpoints', async () => {
  const model = 'gpt-6.3-astra', system = 'Long instruction. '.repeat(650)
  const cacheKey = '78b0bde2-976a-4d9b-a796-0b7fc280cc6e'
  const discover = () => Response.json({ models: [{ slug: model, visibility: 'list' }] })
  const tools = [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }]
  const client = setup(({ body }) => {
    if (body.input[0].content[0]?.prompt_cache_breakpoint) {
      return Response.json({ error: { param: 'input[0].content[0].prompt_cache_breakpoint' } }, { status: 400 })
    }
    return body.input.length === 2
      ? completed({ type: 'function_call', namespace: 'dsh', name: 'read', id: 'fc_1', call_id: 'call_1', arguments: '{}' })
      : completed({ type: 'message', content: [{ text: 'OK' }] })
  }, 'fixture', discover)
  await client.adapter.listModels()
  client.adapter.provider.allow = () => ({ cacheKey })
  const reply = await client.run({ model, system, tools })
  const assistant = reply.message({ ...route, model, replayState: reply.replayState })
  const result = createToolResultMessage({ callId: 'call_1', content: [{ type: 'text', text: 'file' }], isError: false })
  await client.run({ model, system, tools, messages: [user, assistant, result] })
  assert.equal(client.requests.length, 3)
  const [, first, second] = client.requests
  for (const { headers, body } of [first, second]) {
    assert.equal(headers.get('session-id'), cacheKey)
    assert.equal(body.prompt_cache_key, cacheKey)
    assert.equal(body.input[0].content, system)
  }
  assert.deepEqual(second.body.input.slice(0, -2), first.body.input)
  assert.equal(second.body.input.at(-1).call_id, 'call_1')
})

test('catalog refresh keeps the last good selection available until a new catalog replaces it', async () => {
  let discover = () => Response.json(catalog)
  const { adapter, provider, run } = setup(() => completed({ type: 'message', content: [{ text: 'OK' }] }),
    'fixture', () => discover())
  await adapter.listModels()
  const pending = Promise.withResolvers()
  discover = () => pending.promise
  const refresh = provider.refresh()
  assert.equal((await run()).blocks()[0].text, 'OK')
  pending.resolve(Response.json({}, { status: 503 }))
  await assert.rejects(refresh)
  assert.equal((await run()).blocks()[0].text, 'OK')
  discover = () => Response.json({ models: [] })
  await provider.refresh()
  await assert.rejects(run())
})

test('only transient opening failures reach the DSH retry policy, never a partial stream', async () => {
  const socket = () => new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'UND_ERR_SOCKET' }) })
  for (const [response, code] of [
    [() => { throw socket() }, 'TRANSPORT'],
    [() => Response.json({}, { status: 503 }), 'SERVER'],
    [() => Response.json({}, { status: 403 }), 'AUTH'],
    [() => Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 }), 'QUOTA'],
  ]) {
    const client = setup(response)
    const policy = client.adapter.providerRetryPolicy()
    assert.equal(policy.maxRetries, 1)
    await client.adapter.listModels()
    await assert.rejects(client.run(), { code })
    assert.equal(policy.retryableCodes.includes(code), ['TRANSPORT', 'SERVER'].includes(code))
    assert.equal(client.requests.length, 2)
  }
  const interrupted = setup(() => new Response(new ReadableStream({
    start(controller) { controller.error(socket()) },
  }), { headers: { 'content-type': 'text/event-stream' } }))
  await interrupted.adapter.listModels()
  await assert.rejects(interrupted.run(), err => !interrupted.adapter.providerRetryPolicy().retryableCodes.includes(err.code))
  assert.equal(interrupted.requests.length, 2)
})

test('unsupported SIWC input is a request error, with no leaked details or retry', async () => {
  const error = { code: 'subscription_sharing_unsupported_capability', param: 'tools[0]', message: 'SECRET' }
  for (const response of [
    () => Response.json({ error }, { status: 400 }),
    () => new Response('event: response.failed\ndata: ' + JSON.stringify({
      type: 'response.failed', response: { status: 'failed', error },
    }) + '\n\n', { headers: { 'content-type': 'text/event-stream' } }),
  ]) {
    const client = setup(response)
    await client.adapter.listModels()
    await assert.rejects(client.run(), e => e.code === 'INVALID_REQUEST' && !e.message.includes('SECRET'))
    assert.equal(client.requests.length, 2)
  }
})

test('generic input errors mentioning cache settings never replay a request', async () => {
  const model = 'gpt-6.3-astra', system = 'Long context. '.repeat(500)
  const discover = () => Response.json({ models: [{ slug: model, visibility: 'list' }] })
  const invalid = setup(() => Response.json({ error: { param: 'input',
    message: 'Malformed input near prompt_cache_key and prompt_cache_breakpoint' } }, { status: 400 }), 'fixture', discover)
  await invalid.adapter.listModels()
  invalid.adapter.provider.allow = () => ({ cacheKey: 'fixture-key' })
  await assert.rejects(invalid.run({ model, system }))
  assert.equal(invalid.requests.length, 2)
})
