import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { registerPanel } from '../src/panel.mjs'
import { createTurnGuard } from '../src/index.mjs'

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

function loop(origin) {
  const session = { header: { origin } }
  const events = {}
  const allow = createTurnGuard({
    sessions: new Map([['main', session]]),
    on(key, listener) { events[key] = listener },
  })
  const signal = new AbortController().signal
  const verify = extra => allow({ sessionId: 'main', signal, ...extra })
  const claim = (step, ...sources) => events['agent/pre-step']({
    agent: { session }, signal, step, messages: sources.map(source => ({ role: 'user', source })),
  }, () => 'enter')
  return { claim, verify, end: () => events['session/event'](session, { type: 'turn/end' }) }
}

const owner = { kind: 'user', rpcId: 'owner' }

test('DSH appending a PTC reset after a real prompt does not change the initiator', () => {
  const { claim, verify, end } = loop()
  const messages = [owner, { kind: 'runtime-context', form: 'snapshot' }, { kind: 'ptc-mode' },
    { kind: 'time-context', form: 'snapshot' }].map(source => ({ role: 'user', source }))
  assert.equal(claim(1, owner), 'enter')
  verify({ messages })
  claim(2)
  verify({ messages: [...messages, { role: 'assistant' }, { role: 'tool' }] })
  assert.throws(() => verify({ signal: new AbortController().signal }), /主会话/)
  assert.throws(() => verify({ sessionId: 'unknown' }), /主会话/)
  assert.throws(() => verify({ purpose: 'title' }), /主会话/)
  end()
  assert.throws(() => verify({ messages }), /主会话/)
  claim(1, { kind: 'retry', rpcId: 'again' })
  verify()
})

test('history, background input and other callers cannot authorize a turn', () => {
  const { claim, verify } = loop()
  const history = { messages: [{ role: 'user', source: owner }] }
  claim(1)
  assert.throws(() => verify(history), /主会话/)
  for (const source of [{ kind: 'schedule' }, { kind: 'user' }, { ...owner, principal: {} }, { kind: 'ptc-mode' }]) {
    claim(1, source)
    assert.throws(() => verify(history), /主会话/)
    claim(1, source, owner)
    assert.throws(() => verify(history), /主会话/)
    claim(1, owner)
    claim(2, source)
    assert.throws(() => verify(history), /主会话/)
  }
  for (const origin of ['subagent', 'side']) {
    const child = loop(origin)
    child.claim(1, owner)
    assert.throws(() => child.verify(history), /主会话/)
  }
})

test('background authority is explicit, visible, and reversible from model settings', async () => {
  const account = { state: 'connected', count: 1 }
  const card = await panel({
    status: async () => account,
    enableBackground: async () => ({ ...account, background: true }),
    disableBackground: async () => account,
  })
  const note = () => card.ui().notes.find(n => n.button?.command.operation.endsWith('Background'))
  assert.match(note().button.confirm.body, /套餐/)
  assert.throws(() => card.start('disableBackground'))
  card.start('enableBackground')
  await setImmediate()
  assert.equal(note().button.command.operation, 'disableBackground')
  card.start('disableBackground')
  await setImmediate()
  assert.equal(note().button.command.operation, 'enableBackground')
})
