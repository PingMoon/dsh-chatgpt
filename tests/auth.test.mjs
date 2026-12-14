import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { generateKeyPair, exportJWK, SignJWT } from 'jose'
import { createAuth } from '../src/auth.mjs'
import { createProvider } from '../src/provider.mjs'
import { ChatGPTAdapter } from '../src/adapter.mjs'
import { mount } from '../src/index.mjs'

const issuer = 'https://auth.openai.com'
const clientId = 'oaiapp_local_fixture'
const keys = await generateKeyPair('RS256')
const jwk = await exportJWK(keys.publicKey)
const direct = 'resource.invoke chatgpt.tokens.use.direct'

function fixture() {
  let record
  let authorization
  let queued = Promise.resolve()
  const calls = []
  const store = {
    async read() { return structuredClone(record) },
    async write(next) { record = structuredClone(next) },
    lock(fn) {
      const action = queued.then(fn)
      queued = action.catch(() => {})
      return action
    },
  }
  const options = {
    scope: direct,
    clientId,
    sub: 'user',
    async openBrowser(url) {
      const auth = new URL(url)
      assert.equal(auth.origin, issuer)
      authorization = auth.searchParams
      const callback = new URL(authorization.get('redirect_uri'))
      assert.equal(callback.hostname, '127.0.0.1')
      callback.search = new URLSearchParams({
        state: options.wrongState ? 'wrong' : authorization.get('state'), code: 'fake-code', client_id: options.clientId,
      })
      const result = await fetch(callback)
      if (result.ok) {
        assert.equal(result.headers.get('referrer-policy'), 'no-referrer')
        assert.match(await result.text(), /https:\/\/chatgpt.com\/settings\/usage/)
      }
    },
    async fetcher(url, { body }) {
      assert.equal(new URL(url).origin, issuer)
      const path = new URL(url).pathname
      if (path === '/.well-known/openid-configuration') {
        return Response.json({ issuer, jwks_uri: issuer + '/keys', revocation_endpoint: issuer + '/revoke' })
      }
      if (path === '/keys') return Response.json({ keys: [jwk] })
      const form = Object.fromEntries(body)
      calls.push(form)
      assert.equal(form.client_id, options.clientId)
      if (path === '/revoke') return new Response('', { status: options.revokeStatus ?? 200 })
      assert.equal(path, '/api/accounts/oauth/token')
      if (options.error) return Response.json({ error: options.error, description: 'private-data' }, { status: 400 })
      const response = { access_token: 'access-' + calls.length, refresh_token: 'refresh-' + calls.length,
        expires_in: 3600, scope: options.scope, token_type: 'Bearer' }
      if (form.grant_type === 'authorization_code') {
        assert.equal(form.redirect_uri, authorization.get('redirect_uri'))
        assert.equal(createHash('sha256').update(form.code_verifier).digest('base64url'),
          authorization.get('code_challenge'))
        response.id_token = await new SignJWT({
          nonce: options.badNonce ? 'invalid' : authorization.get('nonce'), email: 'test@example.invalid',
        }).setProtectedHeader({ alg: 'RS256' }).setSubject(options.sub).setIssuer(issuer)
          .setAudience(options.clientId).setExpirationTime('1h').sign(options.signer ?? keys.privateKey)
      }
      return Response.json(response)
    },
  }
  const restart = () => createAuth({
    store, fetcher: (...args) => options.fetcher(...args), openBrowser: url => options.openBrowser(url),
    onInvalidated: () => options.onInvalidated?.(),
  })
  return { auth: restart(), restart, calls, store, options, query: () => authorization }
}

test('new registration, single-flight rotation, delayed 401, revoke and reauthorize', async () => {
  const { auth, calls, store, query } = fixture()
  await auth.login()
  assert.equal(query().get('client_id'), 'dynamic_agent_client')
  assert.equal(query().get('agent_name_hint'), 'PingMoon Connect')
  const host = query().get('ext_agent_host_id')
  assert.match(host, /^urn:uuid:/)
  assert.equal((await auth.status()).state, 'connected')
  const first = await auth.token()
  const next = await Promise.all(Array.from({ length: 8 }, () => auth.token(undefined, first)))
  assert.deepEqual([...new Set(next)], ['access-2'])
  assert.equal(await auth.token(undefined, first), 'access-2')
  assert.equal(calls.length, 2)
  assert.equal(calls[1].refresh_token, 'refresh-1')
  assert.equal((await store.read()).refreshToken, 'refresh-2')
  assert.equal(await auth.logout(), true)
  assert.equal(calls[2].token, 'refresh-2')
  assert.deepEqual(await auth.status(), { state: 'signed-out', canSwitch: true })
  assert.deepEqual(await store.read(), { hostId: host, clientId, sub: 'user' })
  await auth.login()
  assert.equal(query().get('client_id'), clientId)
  assert.equal(query().get('ext_agent_host_id'), host)
  assert.equal(query().has('agent_name_hint'), false)
  assert.equal(query().has('id_token_hint'), false)
})

test('identity-only grant blocks inference, explicit reconsent can enable it', async () => {
  const { auth, calls, options, query } = fixture()
  options.scope = 'openid email'
  await auth.login()
  assert.equal((await auth.status()).state, 'plan-usage-off')
  await assert.rejects(auth.token(), /套餐/)
  assert.equal(calls.length, 1)
  options.scope = direct
  await auth.login()
  assert.equal(query().get('prompt'), 'consent')
  assert.equal(query().has('id_token_hint'), false)
  assert.equal((await auth.status()).state, 'connected')
})

test('rejects wrong state, incorrect nonce and a token signed by another key', async () => {
  const { auth, calls, options } = fixture()
  options.wrongState = true
  await assert.rejects(auth.login(), /回调/)
  assert.equal(calls.length, 0)
  options.wrongState = false
  options.badNonce = true
  await assert.rejects(auth.login(), /不匹配/)
  options.badNonce = false
  options.signer = (await generateKeyPair('RS256')).privateKey
  await assert.rejects(auth.login(), /校验失败/)
  assert.deepEqual(await auth.status(), { state: 'signed-out', canSwitch: false })
})

test('abort closes the callback listener without exposing the browser URL', async () => {
  const { auth, options } = fixture()
  const abort = new AbortController()
  let callback
  options.openBrowser = async url => {
    callback = new URL(url).searchParams.get('redirect_uri')
    abort.abort()
  }
  await assert.rejects(auth.login(abort.signal), { name: 'AbortError' })
  await assert.rejects(fetch(callback))
})

test('temporary errors preserve the session, unusable refresh requires a new login', async () => {
  const { auth, options, store } = fixture()
  let invalidated = 0
  options.onInvalidated = () => { invalidated++ }
  await auth.login()
  const token = await auth.token()
  options.error = 'private-data'
  await assert.rejects(auth.token(undefined, token), err => !err.message.includes('private-data'))
  assert.equal(invalidated, 0)
  assert.equal(await auth.token(), token)
  options.error = 'invalid_grant'
  await assert.rejects(auth.token(undefined, token), /重新登录/)
  assert.equal(invalidated, 1)
  assert.deepEqual(await auth.status(), { state: 'needs-sign-in', canSwitch: true })
  assert.equal((await store.read()).refreshToken, undefined)
})

test('a failed exchange retains the issued registration, failed revocation still clears local tokens', async () => {
  const { auth, options, query, store, restart } = fixture()
  options.error = 'invalid_grant'
  await assert.rejects(auth.login(), /重新登录/)
  options.error = undefined
  await auth.login()
  assert.equal(query().get('client_id'), clientId)
  options.revokeStatus = 400
  assert.equal(await auth.logout(), false)
  assert.deepEqual(await restart().status(), { state: 'signed-out', canSwitch: true, revocationUnconfirmed: true })
  assert.equal((await store.read()).accessToken, undefined)
})

test('switching requires logout and replaces the registration only after successful verification', async () => {
  const { auth, options, store, query } = fixture()
  const change = signal => auth.login(signal, { newAccount: true })
  await auth.login()
  await assert.rejects(change(), /先退出/)
  await auth.logout()
  const original = await store.read()
  options.sub = 'other'
  await assert.rejects(auth.login(), /不匹配/)
  await assert.rejects(change(), /其他 ChatGPT/)
  options.clientId = 'another-client'
  options.error = 'invalid_grant'
  await assert.rejects(change(), /重新登录/)
  assert.deepEqual(await store.read(), original)
  options.error = undefined
  const exchange = options.fetcher
  const stop = new AbortController()
  options.fetcher = async (...args) => {
    const result = await exchange(...args)
    if (args[0].endsWith('/keys')) stop.abort()
    return result
  }
  await assert.rejects(change(stop.signal), { name: 'AbortError' })
  assert.deepEqual(await store.read(), original)
  options.fetcher = exchange
  await change()
  assert.equal(query().get('client_id'), 'dynamic_agent_client')
  assert.equal(query().get('ext_agent_host_id'), original.hostId)
  assert.equal((await store.read()).clientId, options.clientId)
  assert.equal((await store.read()).sub, options.sub)
})

test('welcome persists until dismissed, never reappears on refresh or legacy sessions', async () => {
  const { auth, restart, store } = fixture()
  await auth.login()
  assert.equal((await restart().status()).showWelcome, true)
  await auth.dismissWelcome()
  await auth.token(undefined, await auth.token())
  assert.equal((await restart().status()).showWelcome, false)
  const legacy = await store.read()
  delete legacy.showWelcome
  await store.write(legacy)
  assert.equal((await restart().status()).showWelcome, false)
  await auth.logout()
  await auth.login()
  assert.equal((await auth.status()).showWelcome, false)
})

test('logout clears tokens before revocation and cannot overwrite a later login', async () => {
  const { auth, restart, store, options } = fixture()
  await auth.login()
  const client = restart()
  const exchange = options.fetcher
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  let invalidated = 0
  options.onInvalidated = () => { invalidated++ }
  options.fetcher = (url, init) => {
    if (!url.endsWith('/revoke')) return exchange(url, init)
    started.resolve()
    return finish.promise
  }
  const pending = auth.logout()
  await started.promise
  assert.equal(invalidated, 1)
  assert.equal((await store.read()).refreshToken, undefined)
  assert.equal((await client.status()).revocationUnconfirmed, true)
  await client.login()
  finish.resolve(new Response())
  assert.equal(await pending, true)
  assert.equal((await client.status()).state, 'connected')
})

test('stale authorization cannot overwrite a concurrent token rotation', async () => {
  const { auth, restart, options } = fixture()
  await auth.login()
  const token = await auth.token()
  const other = restart()
  const exchange = options.fetcher
  let rotated
  options.fetcher = async (url, init) => {
    if (url.endsWith('/keys')) rotated = await other.token(undefined, token)
    return exchange(url, init)
  }
  await assert.rejects(auth.login(), /状态已改变/)
  assert.equal(await auth.token(), rotated)
})

test('logout racing a refresh revokes the newest grant and never returns a replacement token', async () => {
  const { auth, options, store, calls } = fixture()
  await auth.login()
  const previous = await auth.token()
  const exchange = options.fetcher
  let logout
  options.fetcher = (url, init) => {
    if (init.body?.get('grant_type') === 'refresh_token') logout = auth.logout()
    return exchange(url, init)
  }
  await assert.rejects(auth.token(undefined, previous), /登录/)
  assert.equal(await logout, true)
  assert.equal(calls.at(-1).token, 'refresh-2')
  assert.equal((await store.read()).accessToken, undefined)
})

test('a running task accepts ordinary rotation, never another login across processes or a late 401', async () => {
  const { auth, restart, options } = fixture()
  await auth.login()
  const task = { grant: {} }
  const first = await auth.token(undefined, undefined, task)
  const client = restart()
  const next = await client.token(undefined, first)
  assert.equal(await auth.token(undefined, first, task), next)
  await client.logout()
  options.sub = 'different-user'
  options.clientId = 'different-client'
  await client.login(undefined, { newAccount: true })
  await assert.rejects(auth.token(undefined, undefined, task), /登录|账号/)
  await assert.rejects(auth.token(undefined, next, task), /登录|账号/)
  assert.ok(await auth.token())
})

test('terminal refresh reports AUTH even when resetting the provider aborts its own waiters', async () => {
  const { auth, options } = fixture()
  await auth.login()
  const provider = createProvider({ auth, async fetcher(url) {
    return String(url).endsWith('/models')
      ? Response.json({ models: [{ slug: 'test', visibility: 'list' }] })
      : Response.json({ error: { message: 'private' } }, { status: 401 })
  } })
  const adapter = new ChatGPTAdapter({ ...provider, allow: () => ({ grant: {} }) })
  const { signal } = new AbortController()
  await adapter.listModels()
  options.error = 'invalid_grant'
  options.onInvalidated = () => provider.reset()
  await assert.rejects(Array.fromAsync(adapter.stream({ model: 'test', signal, messages: [] })),
    e => e.code === 'AUTH' && e.message.includes('登录') && !e.message.includes('private'))
  assert.equal(signal.aborted, false)
  assert.equal((await auth.status()).state, 'needs-sign-in')
})

test('unattended work requires encrypted per-login opt-in, survives rotation and stops on revocation', async () => {
  const { auth, restart } = fixture()
  await auth.login()
  const bg = { grant: {}, background: true }
  await assert.rejects(auth.token(undefined, undefined, bg), /后台/)
  await auth.setBackground(true)
  const current = await auth.token(undefined, undefined, bg)
  await auth.token(undefined, current, bg)
  assert.equal((await restart().status()).background, true)
  await auth.setBackground(false)
  await assert.rejects(auth.token(undefined, undefined, bg), /后台/)
  await auth.setBackground(true)
  await auth.logout()
  await auth.login()
  await assert.rejects(auth.token(undefined, undefined, { grant: {}, background: true }), /后台/)
})

test('logout between a tool call and its result cannot forward the old turn to the next login', async t => {
  const { options } = fixture()
  const session = { id: 'test', header: {} }
  const signal = new AbortController().signal
  const events = {}, requests = [], cancelled = []
  const agents = [
    ['running', 'liu-chatgpt'], ['idle', 'liu-chatgpt'], ['running', 'deepseek'],
  ].map(([status, provider]) => ({
    status, session: { requestContext: () => ({ provider }) },
    cancel: (cause, options) => cancelled.push([status, provider, cause.kind, options.keepInbox]),
  }))
  let record, key = null, adapter
  const actions = mount({
    get: name => name === 'agents' ? { list: () => agents } : undefined,
    profileContext: { dir: 'mock' },
    credentials: {
      readRecord: async () => record,
      async modifyRecord(_id, edit) { record = (await edit(record)) ?? record },
    },
    sessions: new Map([[session.id, session]]),
    on(type, listener) { (events[type] ??= []).push(listener) },
    effect(fn) { t.after(fn()) },
    connectorAccounts: { register: () => () => {} },
    agentDefaultModel: { currentSelection: () => ({ provider: 'liu-chatgpt' }) },
    llm: { registerAdapter(_ids, value) { adapter = value; return { replace() {} } } },
  }, {
    keychain: async () => ({ getPassword: async () => key, setPassword: async value => { key = value } }),
    openBrowser: options.openBrowser,
    async fetcher(url, init) {
      if (String(url).startsWith(issuer)) return options.fetcher(url, init)
      if (String(url).endsWith('/models')) return Response.json({ models: [{ slug: 'demo', visibility: 'list' }] })
      requests.push(JSON.parse(init.body))
      const output = [{ type: 'function_call', name: 'read', namespace: 'dsh', call_id: 'call', arguments: '{}' }]
      return new Response('data: ' + JSON.stringify({ type: 'response.completed', response: { output } }) + '\n\n',
        { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const start = (step, messages) => events['agent/pre-step'][0]({ agent: { session }, signal, step, messages }, () => {})
  const send = messages => Array.fromAsync(adapter.stream({ sessionId: session.id, signal, model: 'demo',
    messages, tools: [{ name: 'read', parameters: { type: 'object' } }] }))
  const messages = [{ role: 'user', source: { kind: 'user', rpcId: 'a' }, content: [{ type: 'text', text: 'A-only' }] }]
  assert.equal((await actions.login(false, () => {})).state, 'connected')
  start(1, messages)
  assert.equal((await send(messages)).at(-1).reason.kind, 'tool-calls')
  assert.equal((await actions.logout()).revoked, true)
  assert.deepEqual(cancelled, [['running', 'liu-chatgpt', 'hook', true]])
  options.clientId = 'another-client'
  options.sub = 'another-user'
  assert.equal((await actions.login(true, () => {})).state, 'connected')
  start(2, [])
  await assert.rejects(send([...messages,
    { role: 'tool', toolCallId: 'call', content: [{ type: 'text', text: 'A-only result' }] },
  ]), { code: 'UNSUPPORTED_OPTION' })
  assert.equal(requests.length, 1)
})
