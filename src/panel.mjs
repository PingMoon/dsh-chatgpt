import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const button = (operation, label, variant, confirm) => ({
  label, command: { kind: 'start', operation }, ...(variant && { variant }), ...(confirm && { confirm }),
})
const login = button('login', 'Continue with ChatGPT', 'primary')
const other = button('other', '使用其他账号')
const cancel = { label: '取消登录', command: { kind: 'cancel' } }
const refresh = button('refresh', '刷新模型')
const usage = button('usage', '管理用量')
const security = button('security', '管理云端授权')
const logout = button('logout', '退出登录', 'ghost', {
  title: '退出本机 ChatGPT？',
  body: '将停止当前请求，清除本机令牌并尝试撤销本次登录。已有会话和文件会保留，使用此模型的会话需重选模型。卸载前请先完成退出。',
  label: '确认退出',
})
const change = button('switch', '换账号', 'ghost', {
  title: '退出当前账号并切换？',
  body: '先退出本机，确认本次登录已撤销后再打开浏览器。取消新登录不会恢复旧登录。换号后建议新建会话，避免把历史内容发送给新账号。',
  label: '继续换号',
})
const enable = button('enableBackground', '允许后台任务', undefined, {
  title: '允许本机 DSH 在后台使用 ChatGPT？',
  body: '本配置中的定时任务、目标续作、作业唤醒和中断恢复可以在你离开后发送上下文和工具结果，消耗本次登录的套餐或点数。仅在个人专用、任务来源可信的配置上开启。',
  label: '确认允许',
})
const disable = button('disableBackground', '关闭后台任务')
const hint = '会将所需的对话、图片、文件引用和工具结果发给 OpenAI。审核、标题、摘要和子任务也会消耗 ChatGPT 套餐或点数。'
const consent = '在浏览器授权使用 ChatGPT 套餐。令牌加密保存在此 Mac，不会自动使用付费 API。'
const stages = {
  browser: '等待浏览器确认', loading: '已登录，正在加载模型', cancel: '正在取消登录',
  logout: '正在退出并撤销本次登录', refresh: '正在刷新模型', restore: '正在恢复默认模型',
  enableBackground: '正在允许后台任务', disableBackground: '正在关闭后台任务',
  usage: '正在打开用量设置', security: '正在打开安全设置', dismiss: '正在保存',
}

function present({ account, operation }) {
  const { state, count, email, message } = account
  const view = { phase: 'checking', status: '正在检查登录状态', buttons: [], notes: [] }
  if (operation) {
    view.status = stages[operation.phase]
    if (operation.phase === 'browser') {
      view.phase = 'connecting'
      view.buttons = [cancel]
      view.detail = '请在这台 Mac 上确认授权。如果已关闭浏览器，可以取消后重试。'
    }
    return view
  }

  const match = /^([a-z0-9._+-])[^@\s]*@([a-z0-9.-]+)$/i.exec(email ?? '')
  const identity = match ? match[1] + '***@' + match[2] : '已登录'
  if (state === 'connected') {
    Object.assign(view, {
      phase: 'connected', badge: '已连接', status: identity + ' · ' + count + ' 个可用模型',
      buttons: [refresh, usage, change, logout],
      detail: !count ? '暂未获取到可用模型，请刷新列表。'
        : '在新会话的模型菜单中选择 ChatGPT 下的模型。DSH 会记住你的选择。',
    })
    view.notes.push(account.background
      ? { text: '已允许本次登录在后台使用套餐。关闭后不再接受新的后台请求。', button: disable }
      : { text: '独立后台任务已关闭。当前对话的审核、压缩和子任务可用。', button: enable })
    if (account.showWelcome) view.notes.push({
      text: '已启用 ChatGPT 套餐。你可以在 ChatGPT 设置中管理用量。', button: button('dismiss', '知道了'),
    })
  } else if (state === 'signed-out') {
    const status = account.cancelled ? '已取消登录' : account.revoked ? '本机已退出，本次登录已撤销'
      : account.restored ? '已恢复默认模型 · ' + account.restored : '未登录'
    Object.assign(view, {
      phase: 'disconnected', status, detail: consent, connect: login.command,
      buttons: account.canSwitch ? [login, other] : [login],
    })
    if (account.selected) {
      view.notes.push(account.previous ? {
        text: '原默认模型 · ' + account.previous.model,
        button: button('restore', '恢复原默认模型', undefined, {
          title: '恢复新会话默认模型？', body: '将切回 ' + account.previous.provider + ' / ' + account.previous.model + '。不会发送消息。', label: '确认恢复',
        }),
      } : { text: '当前默认仍是 ChatGPT。请在新会话中重选模型，或在这里重新登录。' })
    }
    if (account.canSwitch) view.notes.push({ text: '彻底解绑请到「使用 ChatGPT 登录」中断开本应用。', button: security })
  } else if (state === 'plan-usage-off' || state === 'needs-sign-in') {
    Object.assign(view, { phase: 'disconnected', connect: login.command,
      status: state === 'plan-usage-off' ? '未授权使用 ChatGPT 套餐' : '需要重新登录',
      detail: '请在浏览器中确认账号及套餐授权。',
      buttons: account.canSwitch ? [login, other] : [login, logout] })
  } else if (state === 'unavailable') {
    Object.assign(view, { phase: 'unavailable', status: '暂时无法读取账号', buttons: [refresh] })
  }
  if (account.revocationUnconfirmed) {
    const warning = { text: '本机已退出，云端撤销未确认。请在 ChatGPT 的安全设置中检查连接。' }
    if (message) view.notes.push(warning)
    else view.failure = warning
  }
  if (message) view.failure = { text: message }
  return view
}

export function registerPanel(ctx, actions) {
  let view = { account: { state: 'checking' } }
  let generation = 0, closed = false
  const listeners = new Set()
  function publish(next) {
    if (closed) return
    view = next
    for (const notify of listeners) notify()
  }

  async function run(operation) {
    const { kind, id } = operation
    const stage = phase => publish({ account: view.account, operation: { id, kind, phase } })
    const original = view.account
    let account
    try {
      if (kind === 'usage' || kind === 'security') {
        await promisify(execFile)('/usr/bin/open', ['https://chatgpt.com/settings/' + kind], { timeout: 10_000 })
        account = original
      } else if (kind === 'login' || kind === 'other' || kind === 'switch') {
        if (kind === 'switch') account = await actions.logout()
        if (!closed && (!account || account.revoked)) {
          stage('browser')
          account = await actions.login(kind !== 'login', stage)
        }
      } else account = await actions[kind](original.previous)
    } catch {
      account = await actions.status().catch(() => ({ state: 'unavailable' }))
      account.message = '操作未完成，请检查网络与本机钥匙串后重试。'
    }
    if (closed) return
    const outcome = account.cancelled ? 'cancelled'
      : account.message || account.revocationUnconfirmed || account.state === 'unavailable' ? 'failed' : 'succeeded'
    publish({ account, result: { id, kind, outcome } })
  }

  const source = {
    snapshot: () => view,
    observe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async refresh() {
      if (closed || view.operation) return
      const request = ++generation
      const account = await actions.status().catch(() => ({ state: 'unavailable' }))
      if (request === generation) publish({ account })
    },
    start(kind) {
      const { buttons, notes } = present(view)
      if (closed || ![...buttons, ...notes.map(n => n.button)].some(b => b?.command.operation === kind)) {
        throw Error('当前状态不支持该操作。')
      }
      ++generation
      const operation = { id: randomUUID(), kind, phase: kind === 'switch' ? 'logout' : kind }
      if (kind !== 'login' && kind !== 'other') publish({ account: view.account, operation })
      void run(operation)
      return operation.id
    },
    cancel(id) {
      if (closed || view.operation?.id !== id || view.operation.phase !== 'browser') return
      publish({ account: view.account, operation: { ...view.operation, phase: 'cancel' } })
      actions.cancel()
    },
  }

  ctx.effect(() => {
    const unregister = ctx.connectorAccounts.register({
      key: 'liu-chatgpt', packageName: 'dsh-chatgpt', source, present,
      operations: ['login', 'other', 'switch', 'refresh', 'logout', 'usage', 'security', 'dismiss', 'restore',
        'enableBackground', 'disableBackground'].map(kind => ({ kind })),
      copy: { title: 'ChatGPT', hint, activation: { title: '使用 ChatGPT 套餐', body: consent, connect: login.label } },
    })
    return () => { closed = true; unregister() }
  })
  return source.refresh
}
