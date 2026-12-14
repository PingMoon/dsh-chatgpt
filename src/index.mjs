import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { attributionHeaders, resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm'
import { ChatGPTAdapter } from './adapter.mjs'
import { createAuth, AuthError } from './auth.mjs'
import { registerPanel } from './panel.mjs'
import { createProvider } from './provider.mjs'
import { createTransport } from './transport.mjs'
import { createStore } from './store.mjs'
import { createTurnGuard } from './turns.mjs'

export const name = 'liu-chatgpt'
export const inject = ['llm', 'sessions', 'profileContext', 'credentials', 'connectorAccounts', 'agentDefaultModel']

async function openBrowser(url) {
  const site = new URL(url)
  if (site.origin !== 'https://auth.openai.com' || site.pathname !== '/api/accounts/authorize') {
    throw new Error('无效登录地址。')
  }
  await promisify(execFile)('/usr/bin/open', [url], { timeout: 15_000 })
}

export { createTurnGuard }

export function apply(ctx) { mount(ctx) }

export function mount(ctx, io = {}) {
  const store = createStore(ctx.credentials, ctx.profileContext.dir, io.keychain)
  const transport = io.fetcher ? io : createTransport()
  const defaults = ctx.agentDefaultModel
  let stopped = false, login, update
  const allow = createTurnGuard(ctx)
  const auth = createAuth({
    store, openBrowser: io.openBrowser ?? openBrowser, fetcher: transport.fetcher,
    onInvalidated() {
      reset()
      // Match DSH's account provider. A tool can still be running between two requests.
      for (const agent of ctx.get?.('agents')?.list() ?? []) {
        if (agent.status === 'running' && agent.session.requestContext()?.provider === name) {
          agent.cancel({ kind: 'hook', reason: 'liu-chatgpt/signed-out' }, { keepInbox: true })
        }
      }
      if (!stopped) { changed(); update?.() }
    },
  })
  const provider = createProvider({ auth, headers: attributionHeaders(), fetcher: transport.fetcher })
  function reset() { allow.reset(); provider.reset() }
  const adapter = new ChatGPTAdapter({
    ...provider, allow,
    readImage: (ref, target, signal) => ctx.get('attachments')?.readImageRequest(ref, target, signal),
    imageAccess(ref) {
      const attachments = ctx.get('attachments')
      if (attachments) return resolveImageAttachmentAccess(attachments, path => ctx.get('fs')?.processPathFromHostPath(path), ref)
    },
    async models() {
      try { return await provider.models() }
      catch { return [] }
    },
  })
  const registration = ctx.llm.registerAdapter([name], adapter)
  const changed = () => { if (!stopped) registration.replace([name]) }

  // A model selection event precedes the host's write of the new default.
  ctx.on('session/event', (_, event) => {
    if (event.type !== 'model/selection' || event.data.provider !== name) return
    const previous = defaults.currentSelection()
    if (previous.provider === name) return
    void store.lock(async () => {
      const record = await store.read()
      if (record?.accessToken) await store.write({ ...record, previousModel: previous })
    }).catch(() => ctx.logger.warn('未能保存上一个默认模型。'))
  })

  async function status() {
    const account = await auth.status()
    const selected = defaults.currentSelection().provider === name
    const previous = selected && account.state === 'signed-out' ? (await store.read())?.previousModel : undefined
    return { ...account, selected, previous, count: provider.count() }
  }

  async function refresh() {
    let message
    try { await provider.refresh() }
    catch (error) {
      message = error instanceof AuthError ? error.message : provider.count()
        ? '刷新失败，已保留上次的模型列表。请检查网络后重试。' : '模型加载失败。请检查网络后刷新模型。'
    }
    changed()
    return { ...await status(), message }
  }

  const actions = {
    status, refresh,
    async enableBackground() { await auth.setBackground(true); return status() },
    async disableBackground() { await auth.setBackground(false); return status() },
    async login(newAccount, stage) {
      reset()
      login = new AbortController()
      try {
        await auth.login(login.signal, { newAccount })
      } catch (error) {
        const account = await status()
        if (login.signal.aborted) return { ...account, cancelled: true }
        return { ...account, message: error instanceof AuthError ? error.message : '登录失败，请重试。' }
      } finally { login = undefined }
      if (stopped) return
      stage('loading')
      return refresh()
    },
    cancel() { login?.abort() },
    async dismiss() {
      await auth.dismissWelcome()
      return status()
    },
    async logout() {
      reset()
      const revoked = await auth.logout()
      return { ...await status(), revoked }
    },
    async restore(previous) {
      const current = await status()
      if (!previous || current.previous?.provider !== previous.provider || current.previous?.model !== previous.model
          || previous.provider === name) return current
      try {
        if (!await ctx.llm.isModelInCatalog(previous.provider, previous.model)) throw Error()
        await ctx.llm.resolveCallConfig(previous)
        if (defaults.currentSelection().provider !== name) return status()
        await defaults.saveSelection(previous)
        const active = defaults.currentSelection()
        if (active.provider !== previous.provider || active.model !== previous.model) throw Error()
        changed()
        return { ...await status(), restored: previous.model }
      } catch {
        return { ...await status(), message: '无法恢复原模型，请在新会话中选择其他可用模型。' }
      }
    },
  }

  update = registerPanel(ctx, actions)
  ctx.effect(() => () => {
    stopped = true
    login?.abort()
    reset()
    store.dispose()
    return transport.close?.()
  })
  void auth.status().then(async account => {
    if (!stopped && !login && account.state === 'connected') await refresh()
    if (!stopped) update()
  }).catch(() => { if (!stopped) update() })
  return actions
}
