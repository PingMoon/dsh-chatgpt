import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { createLocalJWKSet, jwtVerify } from 'jose'

// https://developers.openai.com/siwc/token-sharing-open-source/sign-in
const issuer = 'https://auth.openai.com'
const resource = 'https://api.openai.com/v1'
const direct = 'chatgpt.tokens.use.direct'
const dynamic = 'dynamic_agent_client'
const terminal = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired',
  'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused'])
const random = () => randomBytes(32).toString('base64url')
const hasPlan = record => Array.isArray(record.scopes) && record.scopes.includes(direct)
const signedIn = record => Boolean(record?.accessToken || record?.idToken)
const received = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<title>PingMoon Connect</title><main><h1>已收到登录回调</h1>
<p>请返回 DSH 的「设置 → 模型 → ChatGPT」查看授权结果。可以关闭此页面，请勿分享地址栏中的链接。</p>
<a href="https://chatgpt.com/settings/usage" target="_blank" rel="noopener noreferrer">在 ChatGPT 管理套餐用量</a></main></html>`

export class AuthError extends Error {}
class InvalidGrant extends AuthError {}
const cancelled = () => new DOMException('已取消 ChatGPT 授权操作', 'AbortError')

// Never expose browser URLs, callback parameters or upstream response bodies in DSH.
async function guarded(fn, signal) {
  try {
    signal?.throwIfAborted()
    return await fn()
  } catch (error) {
    if (signal?.reason instanceof AuthError) throw signal.reason
    if (signal?.aborted) throw cancelled()
    if (error instanceof AuthError) throw error
    throw new AuthError('ChatGPT 授权操作失败，请检查网络和本机凭据存储后重试。')
  }
}

function waitFor(promise, signal) {
  if (!signal) return promise
  const aborted = Promise.withResolvers()
  const stop = () => aborted.reject(cancelled())
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  return Promise.race([promise, aborted.promise])
    .finally(() => signal.removeEventListener('abort', stop))
}

async function authorize(record, openBrowser, signal) {
  const verifier = random()
  const state = random()
  const nonce = random()
  const callback = Promise.withResolvers()
  const server = createServer()
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening', { signal })
    const host = '127.0.0.1:' + server.address().port
    const redirect = 'http://' + host + '/auth/callback'
    server.on('request', (req, res) => {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'")
      res.setHeader('X-Content-Type-Options', 'nosniff')
      if (req.method !== 'GET' || req.headers.host !== host || !req.url.startsWith('/auth/callback?')) {
        res.writeHead(404).end()
        return
      }
      const q = new URLSearchParams(req.url.slice(req.url.indexOf('?') + 1))
      const clientId = q.get('client_id') ?? record.clientId
      const invalid = ['state', 'code', 'client_id'].some(k => q.getAll(k).length > 1)
        || q.get('state') !== state || q.has('error') || !q.get('code')
        || !clientId || clientId === dynamic || (record.clientId && clientId !== record.clientId)
      if (invalid) {
        res.writeHead(400).end('未完成授权，请返回 DSH。')
        callback.reject(new AuthError('ChatGPT 授权已拒绝或回调无效。'))
        return
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(received)
      callback.resolve({ clientId, code: q.get('code'), verifier, nonce, redirect })
    })
    const query = new URLSearchParams({
      client_id: record.clientId ?? dynamic, ext_agent_host_id: record.hostId,
      response_type: 'code', redirect_uri: redirect, resource, state, nonce,
      scope: 'openid profile email offline_access resource.invoke ' + direct,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    })
    if (!record.clientId) query.set('agent_name_hint', 'PingMoon Connect')
    // The browser opener may pass the URL via argv. Keep ID tokens off it.
    if (signedIn(record) && !hasPlan(record)) query.set('prompt', 'consent')
    const launch = Promise.resolve().then(() => openBrowser(issuer + '/api/accounts/authorize?' + query))
    const [result] = await waitFor(Promise.all([callback.promise, launch]), signal)
    return result
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

export function createAuth({ store, openBrowser, fetcher = globalThis.fetch, onInvalidated }) {
  let loginController
  let refresh
  let signingOut
  const lock = fn => store.lock ? store.lock(fn) : fn()

  async function notifyInvalidated() {
    try { await onInvalidated?.() } catch { /* Local credentials are already cleared. */ }
  }

  function request(url, form, signal) {
    const timeout = AbortSignal.timeout(15_000)
    return fetcher(url, {
      ...(form && { method: 'POST', body: new URLSearchParams(form) }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: 'error',
    })
  }

  async function endpoint(field, signal) {
    const res = await request(issuer + '/.well-known/openid-configuration', null, signal)
    if (!res.ok) throw new AuthError('无法获取 OpenAI 授权配置。')
    const doc = await res.json()
    if (doc.issuer !== issuer || new URL(doc[field]).origin !== issuer) {
      throw new AuthError('OpenAI 授权配置无效。')
    }
    return doc[field]
  }

  async function exchange(record, form, nonce, signal) {
    const res = await request(issuer + '/api/accounts/oauth/token',
      { ...form, client_id: record.clientId, resource }, signal)
    const data = await res.json()
    if (!res.ok) {
      const code = data.error?.code ?? data.error
      if (terminal.has(code)) throw new InvalidGrant('ChatGPT 授权已失效，请重新登录。', { cause: code })
      throw new AuthError('ChatGPT 未能完成授权，请稍后重试。')
    }
    let { email, sub } = record
    if (nonce || data.id_token) {
      const keys = await request(await endpoint('jwks_uri', signal), null, signal)
      if (!keys.ok) throw new AuthError('获取 OpenAI 签名密钥失败。')
      const jwks = createLocalJWKSet(await keys.json())
      const { payload } = await jwtVerify(data.id_token, jwks, {
        issuer, audience: record.clientId, algorithms: ['RS256'], requiredClaims: ['exp', 'sub'],
      }).catch(() => { throw new AuthError('ChatGPT 登录身份校验失败。') })
      if (!payload.sub || (nonce && payload.nonce !== nonce) || (sub && sub !== payload.sub)) {
        throw new AuthError('ChatGPT 账号或登录请求不匹配。')
      }
      sub = payload.sub
      email = payload.email ?? email
    }
    const scopes = data.scope == null && !nonce ? record.scopes : (data.scope ?? '').split(/\s+/)
    if (scopes.includes(direct) && (typeof data.access_token !== 'string' || !data.access_token
        || (data.token_type && data.token_type.toLowerCase() !== 'bearer')
        || !Number.isFinite(data.expires_in) || data.expires_in <= 0)) {
      throw new AuthError('ChatGPT 授权响应不完整。')
    }
    return {
      hostId: record.hostId, clientId: record.clientId, sub, email,
      loginId: nonce ? randomUUID() : record.loginId,
      ...(!nonce && record.background === true && { background: true }),
      showWelcome: record.showWelcome ?? !record.sub,
      idToken: data.id_token ?? record.idToken, accessToken: data.access_token,
      refreshToken: data.refresh_token ?? (nonce ? undefined : record.refreshToken),
      scopes, expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : undefined,
    }
  }

  const registration = ({ hostId, clientId, sub }) => ({ hostId, clientId, sub })

  async function login(signal, { newAccount = false } = {}) {
    if (signingOut) throw new AuthError('正在退出 ChatGPT，请稍后重试。')
    if (loginController) throw new AuthError('已有 ChatGPT 登录正在进行。')
    loginController = new AbortController()
    const deadline = AbortSignal.timeout(300_000)
    const attempt = AbortSignal.any([signal, loginController.signal, deadline].filter(Boolean))
    try {
      await guarded(async () => {
        const before = await lock(async () => {
          const current = await store.read()
          if (current?.hostId) return current
          const first = { hostId: 'urn:uuid:' + randomUUID() }
          await store.write(first)
          return first
        })
        attempt.throwIfAborted()
        if (newAccount && signedIn(before)) throw new AuthError('请先退出当前 ChatGPT 账号。')
        const selected = newAccount ? { hostId: before.hostId } : before
        const result = await authorize(selected, openBrowser, attempt)
        if (newAccount && result.clientId === before.clientId) throw new AuthError('请使用其他 ChatGPT 账号或工作区。')
        const pending = { ...selected, clientId: result.clientId }
        // The browser and token exchange run outside the credentials transaction.
        const commit = next => lock(async () => {
          const current = await store.read()
          attempt.throwIfAborted()
          if (!isDeepStrictEqual(current, before)) throw new AuthError('登录状态已改变，请重新登录。')
          await store.write(next)
        })
        let next
        try {
          next = await exchange(pending, {
            grant_type: 'authorization_code', code: result.code,
            code_verifier: result.verifier, redirect_uri: result.redirect,
          }, result.nonce, attempt)
        } catch (error) {
          // Retain an initial registration for retry, never replace an existing one on failure.
          if (!newAccount && !before.sub && error instanceof InvalidGrant && error.cause === 'invalid_grant') {
            await commit({ ...registration(pending), needsSignIn: true })
          }
          throw error
        }
        await commit(next)
      }, attempt)
    } finally {
      loginController = undefined
    }
  }

  function usable(record) {
    if (signingOut || !signedIn(record)) throw new AuthError('请先在 DSH 登录 ChatGPT。')
    if (!hasPlan(record)) throw new AuthError('请在 ChatGPT 登录时允许使用套餐额度。')
    return record
  }

  function token(signal, rejectedToken, { grant = {}, background } = {}) {
    // Persist only a login identifier in the encrypted record. A task holds no tokens.
    function checked(record) {
      const r = usable(record)
      if (background && r.background !== true) {
        throw new AuthError('本次登录未授权后台任务。可在「设置 → 模型 → ChatGPT」中开启。')
      }
      const identity = JSON.stringify([r.hostId, r.clientId, r.sub, r.loginId])
      grant.identity ??= identity
      if (identity !== grant.identity) throw new AuthError('ChatGPT 登录已变化。请在新会话中重新发起任务。')
      return r
    }
    return guarded(async () => {
      const valid = r => r.expiresAt > Date.now() + 60_000 && r.accessToken !== rejectedToken
      const current = checked(await store.read())
      if (valid(current)) return current.accessToken
      signal?.throwIfAborted()
      // Refresh tokens rotate. Persist the replacement even if one waiter cancels.
      refresh ??= lock(async () => {
        const latest = checked(await store.read())
        if (valid(latest)) return latest
        let next
        try {
          if (!latest.refreshToken) throw new InvalidGrant('请重新登录 ChatGPT。')
          next = await exchange(latest, {
            grant_type: 'refresh_token', refresh_token: latest.refreshToken,
          }, undefined, AbortSignal.timeout(6_000))
        } catch (error) {
          if (error instanceof InvalidGrant) await store.write({ ...registration(latest), needsSignIn: true })
          throw error
        }
        await store.write(next)
        if (!hasPlan(next)) throw new InvalidGrant('请在 ChatGPT 登录时允许使用套餐额度。')
        return usable(next)
      }).catch(async error => {
        if (error instanceof InvalidGrant) await notifyInvalidated()
        throw error
      }).finally(() => { refresh = undefined })
      return checked(await waitFor(refresh, signal)).accessToken
    }, signal)
  }

  async function revoke(record) {
    if (!record.refreshToken) return false
    for (let i = 0; i < 2; ++i) {
      if (i) await delay(250)
      try {
        const deadline = AbortSignal.timeout(2_000)
        const res = await request(await endpoint('revocation_endpoint', deadline), {
          client_id: record.clientId, token_type_hint: 'refresh_token', token: record.refreshToken,
        }, deadline)
        if (res.status < 500) return res.status === 200
      } catch { /* Retry once, then finish signing out locally. */ }
    }
    return false
  }

  function logout() {
    if (signingOut) return signingOut
    loginController?.abort()
    signingOut = guarded(async () => {
      const logoutId = randomUUID()
      const current = await lock(async () => {
        const record = await store.read()
        if (!record) return
        await store.write({ ...registration(record), revocationUnconfirmed: true, logoutId })
        return record
      })
      if (!current) return false
      await notifyInvalidated()
      if (!await revoke(current)) return false
      // Another process may have signed in during the network round trip.
      await lock(async () => {
        const latest = await store.read()
        if (latest?.logoutId === logoutId) await store.write(registration(latest))
      })
      return true
    }).finally(() => { signingOut = undefined })
    return signingOut
  }

  function setBackground(enabled) {
    return guarded(() => lock(async () => {
      const record = usable(await store.read())
      await store.write({ ...record, background: enabled })
    }))
  }

  function dismissWelcome() {
    return guarded(() => lock(async () => {
      const record = await store.read()
      if (record?.showWelcome) await store.write({ ...record, showWelcome: false })
    }))
  }

  function status() {
    return guarded(async () => {
      const record = await store.read()
      if (!signedIn(record)) return {
        state: record?.needsSignIn ? 'needs-sign-in' : 'signed-out',
        canSwitch: Boolean(record?.clientId),
        ...(record?.revocationUnconfirmed && { revocationUnconfirmed: true }),
      }
      const { email, expiresAt } = record
      const state = !hasPlan(record) ? 'plan-usage-off'
        : expiresAt <= Date.now() && !record.refreshToken ? 'needs-sign-in' : 'connected'
      return { state, email, expiresAt, ...(record.background === true && { background: true }),
        showWelcome: state === 'connected' && record.showWelcome === true }
    })
  }

  return { login, logout, token, status, dismissWelcome, setBackground }
}
