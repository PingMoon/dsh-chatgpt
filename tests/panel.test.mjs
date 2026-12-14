import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { registerPanel } from '../src/panel.mjs'
import { allowTurn } from '../src/index.mjs'

async function panel(actions) {
  let entry
  const refresh = registerPanel({
    effect: setup => setup(),
    connectorAccounts: { register(value) { entry = value } },
  }, actions)
  await refresh()
  return { ...entry.source, ui: () => entry.present(entry.source.snapshot()) }
}

test('settings share a single cancellable login and hide cancel once committed', async () => {
  const idle = { state: 'signed-out' }
  const ready = { state: 'connected', count: 1, email: 'sample@example.invalid' }
  const first = Promise.withResolvers(), models = Promise.withResolvers()
  let cancelled = 0, attempts = 0
  const card = await panel({
    status: async () => idle,
    login: async (_, stage) => {
      if (++attempts === 1) return first.promise
      stage('loading')
      return models.promise
    },
    cancel() { cancelled++; first.resolve({ ...idle, cancelled: true }) },
  })
  const id = card.start('login')
  assert.throws(() => card.start('login'))
  card.cancel('stale')
  assert.equal(cancelled, 0)
  card.cancel(id)
  await setImmediate()
  assert.equal(card.ui().status, '已取消登录')
  card.cancel(card.start('login'))
  assert.equal(cancelled, 1)
  assert.equal(card.ui().buttons.length, 0)
  models.resolve(ready)
  await setImmediate()
  assert.match(card.ui().status, /^s\*{3}@example.invalid/)
  assert.ok(!JSON.stringify(card.ui()).includes(ready.email))
})

test('unconfirmed revocation stops switching and does not mask a later login error', async () => {
  const disconnected = { state: 'signed-out', canSwitch: true, revocationUnconfirmed: true }
  let logins = 0
  const card = await panel({
    status: async () => ({ state: 'connected', count: 2 }),
    logout: async () => disconnected,
    login: async () => { logins++; return { ...disconnected, message: '请使用其他账号。' } },
  })
  assert.ok(card.ui().buttons.find(b => b.command.operation === 'switch').confirm)
  card.start('switch')
  await setImmediate()
  assert.equal(logins, 0)
  assert.match(card.ui().failure.text, /撤销未确认/)
  card.start('other')
  await setImmediate()
  assert.equal(card.ui().failure.text, '请使用其他账号。')
  assert.match(JSON.stringify(card.ui().notes), /撤销未确认/)
})

test('DSH owner turns with injected context pass, scheduled and delegated turns do not', () => {
  const sessions = new Map([['main', { header: {} }], ['child', { header: { origin: 'subagent' } }]])
  const user = source => ({ role: 'user', source })
  const input = user({ kind: 'user', rpcId: 'test' })
  const context = [user({ kind: 'runtime-context', form: 'snapshot' }),
    user({ kind: 'skill-catalog', form: 'catalog' }), user({ kind: 'time-context', form: 'snapshot' })]
  const verify = (next, extra) => allowTurn({ sessionId: 'main', messages: [input, ...next, ...context], ...extra }, sessions)
  verify([])
  verify([{ role: 'assistant' }, { role: 'tool' }])
  verify([user({ kind: 'retry', rpcId: 'again' })])
  for (const source of [{ kind: 'schedule' }, { kind: 'user' }, { kind: 'user', rpcId: 'share', principal: {} }]) {
    assert.throws(() => verify([user(source)]), /主会话/)
  }
  assert.throws(() => verify([], { sessionId: 'child' }), /主会话/)
  assert.throws(() => verify([], { purpose: 'title' }), /主会话/)
})
