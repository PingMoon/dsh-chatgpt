import test from 'node:test'
import assert from 'node:assert/strict'
import { createTurnGuard } from '../src/index.mjs'

const owner = { kind: 'user', rpcId: 'local' }
const message = source => ({ role: 'user', source })
function host(workingDirectory) {
  const sessions = new Map(), events = {}
  const allow = createTurnGuard({ sessions, on(event, cb) { events[event] = cb },
    get: key => key === 'workingDirectory' ? workingDirectory : undefined })
  function open(id, parentSession, origin = 'subagent') {
    const session = { id, header: parentSession ? { parentSession, origin } : {} }
    sessions.set(id, session)
    let signal
    const agent = { session }
    return {
      id, header: session.header,
      step(step, ...messages) {
        if (step === 1) signal = new AbortController().signal
        events['agent/pre-step']({ agent, signal, step, messages }, () => {})
      },
      claim(step, contexts, prompt) {
        // AgentLoop.Inbox.claim consumes next-step first, then at most one next-turn prompt.
        if (contexts.length) this.event('agent/inbox/spliced', { target: 'next-step', removedCount: contexts.length, inserted: [] })
        if (prompt) this.event('agent/inbox/spliced', { target: 'next-turn', removedCount: 1, inserted: [] })
        this.step(step, ...contexts, ...(prompt ? [prompt] : []))
      },
      event(type, data = {}) { events['session/event'](session, { type, data }) },
      send(purpose) { return allow({ sessionId: id, signal: purpose ? new AbortController().signal : signal, purpose }) },
    }
  }
  return { open, allow }
}

test('local prompt, permission changes, tool reminders and asynchronous DSH review use the same grant', () => {
  const h = host(), s = h.open('root')
  s.claim(1, [message({ kind: 'user-approval' })], message(owner))
  const main = s.send()
  for (const purpose of ['auto-review', 'session-title', 'timeline-report']) assert.equal(s.send(purpose).grant, main.grant)
  for (const kind of ['working-directory', 'plan-mode', 'repeat-tool-reminder', 'tool-jobs', 'timeline-priority']) {
    s.claim(2, [message({ kind, form: 'notice' })])
    assert.equal(s.send().grant, main.grant)
  }
  s.event('turn/end')
  assert.throws(() => s.send('auto-review'))
  s.step(1, message({ kind: 'user-approval' }))
  assert.throws(() => s.send())
  s.step(1, message(owner), message({ kind: 'unexpected', form: 'notice' }))
  assert.throws(() => s.send())
  s.step(1, message(owner), message({ kind: 'plan-mode', principal: { kind: 'guest' } }))
  assert.throws(() => s.send('session-title'))
})

test('PPT render and other DSH next-step contexts continue the same turn without a per-tool allowlist', () => {
  const s = host().open('root')
  s.claim(1, [message({ kind: 'agent-instructions', form: 'instructions' })], message(owner))
  const { grant } = s.send()
  for (let step = 2; step <= 8; step++) s.step(step)
  const image = { ...message({ kind: 'ptc-mode' }), content: [{ type: 'image' }] }
  s.event('agent/inbox/spliced', { target: 'next-step', inserted: [image] })
  s.claim(9, [image])
  assert.equal(s.send().grant, grant)
  s.claim(10, [message({ kind: 'future-context' }), message({ kind: 'tool-jobs' })])
  assert.equal(s.send('auto-review').grant, grant)
  s.event('turn/end')
  s.claim(1, [image])
  assert.throws(() => s.send())
  s.claim(1, [message(owner)], image)
  assert.throws(() => s.send())
  s.claim(1, [image], message({ kind: 'retry', rpcId: 'resume' }))
  s.send()
})

test('a context batch cannot conceal a different caller, a new task or an unrelated agent', () => {
  for (const source of [
    { kind: 'ptc-mode', principal: 'guest' }, { kind: 'user' }, { kind: 'retry' },
    { kind: 'agent-message', senderSessionId: 'other' }, { kind: 'new-agent', form: 'relay' },
    { kind: 'goal' }, { kind: 'session-auto-resume' }, { kind: 'subagent-settled', senderSessionId: 'other' },
    { kind: 'user-question-reply', callId: 'other', outcome: 'answered' },
  ]) {
    const s = host().open('root')
    s.step(1, message(owner))
    s.claim(2, [message({ kind: 'ptc-mode' }), message(source)])
    assert.throws(() => s.send())
    assert.throws(() => s.send('auto-review'))
  }
})

test('a derived signal works only inside the live initiating DSH driver', () => {
  const events = {}, session = { id: 'A', header: {} }, agent = { session }
  let current = agent
  const allow = createTurnGuard({
    sessions: new Map([[session.id, session]]), on(type, cb) { events[type] = cb },
    get: () => ({ currentInitiator: () => current }),
  })
  const controller = new AbortController()
  const send = () => allow({ sessionId: 'A', signal: AbortSignal.any([controller.signal]) })
  events['agent/pre-step']({ agent, step: 1, signal: controller.signal, messages: [message(owner)] }, () => {})
  send()
  current = { session }
  assert.throws(send)
  current = agent
  controller.abort()
  assert.throws(send)
})

test('local plan input is attributed during command execution and cannot be reused', () => {
  const s = host().open('root')
  const note = message({ kind: 'plan-mode', form: 'notice' }), task = message({ kind: 'user' })
  s.event('command/run', { commandId: 'p', name: 'plan', source: { kind: 'user' } })
  s.event('agent/inbox/spliced', { inserted: [note, task] })
  s.event('command/done', { commandId: 'p' })
  s.claim(1, [note, task])
  s.send()
  s.event('turn/end')
  for (const m of [task, message({ kind: 'user' })]) {
    s.step(1, m)
    assert.throws(() => s.send())
  }
  s.claim(1, [note], message(owner))
  s.send()
})

test('only an active local compact command or a bound turn can summarize', () => {
  const s = host().open('root')
  s.event('compaction/start', { sourceCommandId: 'c' })
  assert.throws(() => s.send('compaction'))
  s.event('command/run', { name: 'compact', source: { kind: 'user' }, commandId: 'c' })
  s.event('compaction/start', { sourceCommandId: 'c' })
  s.send('compaction')
  s.event('compaction/end')
  assert.throws(() => s.send('compaction'))
  s.step(1, message(owner))
  s.event('compaction/start')
  assert.equal(s.send('compaction').grant, s.send().grant)
  s.event('compaction/end')
  s.event('turn/end')
  assert.throws(() => s.send('compaction'))
})

test('cache keys follow live sessions, not shared grants, auxiliary requests or account changes', () => {
  const h = host(), p = h.open('local-path'), child = h.open('B', 'local-path')
  p.step(1, message(owner))
  const first = p.send()
  assert.match(first.cacheKey, /^[a-f0-9-]{36}$/)
  p.step(2)
  assert.equal(p.send().cacheKey, first.cacheKey)
  p.event('turn/end')
  p.step(1, message(owner))
  assert.equal(p.send().cacheKey, first.cacheKey)
  for (const purpose of ['session-title', 'timeline-report', 'auto-review']) assert.equal(p.send(purpose).cacheKey, undefined)
  child.step(1, message({ kind: 'agent-message', senderSessionId: p.id, form: 'relay' }))
  assert.equal(child.send().grant, first.grant)
  assert.notEqual(child.send().cacheKey, first.cacheKey)
  h.allow.reset()
  p.step(1, message(owner))
  assert.notEqual(p.send().cacheKey, first.cacheKey)
})

test('only a local unseeded root can group requests by workspace', () => {
  let cwd = '/workspace', remote
  const h = host({ get: () => cwd, host: () => remote }), root = h.open('root')
  // A new live root omits delegationDepth. Persistence writes the default 0.
  const header = { cwd: '/workspace', isSeeded: false }
  Object.assign(root.header, header)
  root.step(1, message(owner))
  assert.equal(root.send().cacheWorkspace, header.cwd)
  root.header.delegationDepth = 0
  assert.equal(root.send().cacheWorkspace, header.cwd)
  cwd = '/moved'
  assert.equal(root.send().cacheWorkspace, undefined)
  cwd = header.cwd
  remote = { id: 'remote', cwd }
  assert.equal(root.send().cacheWorkspace, undefined)
  remote = undefined
  assert.equal(root.send('session-title').cacheWorkspace, undefined)
  for (const changes of [{ isSeeded: true }, { origin: 'side', parentSession: 'root' },
    { delegationDepth: 1 }, { parentSession: 'root' }, { cwd: '' }]) {
    const other = h.open('other')
    Object.assign(other.header, header, changes)
    other.step(1, message(owner))
    assert.equal(other.send().cacheWorkspace, undefined)
  }
  const child = h.open('child', 'root')
  Object.assign(child.header, header)
  child.step(1, message({ kind: 'agent-message', senderSessionId: root.id, form: 'relay' }))
  assert.equal(child.send().cacheWorkspace, undefined)
  root.event('turn/end')
  const scheduled = message({ kind: 'schedule' })
  root.event('agent/inbox/spliced', { target: 'next-turn', inserted: [scheduled] })
  root.claim(1, [], scheduled)
  assert.equal(root.send().cacheWorkspace, undefined)
})

test('an unavailable workspace projection keeps the same private session usable', () => {
  for (const service of [undefined, {}, { get: () => '/workspace', host() { throw new Error('detached') } }]) {
    const root = host(service).open('root')
    Object.assign(root.header, { cwd: '/workspace', isSeeded: false })
    root.step(1, message(owner))
    const first = root.send()
    assert.equal(first.cacheWorkspace, undefined)
    assert.ok(first.cacheKey)
    root.step(2)
    assert.equal(root.send().cacheKey, first.cacheKey)
  }
})

test('child requests and settlement are limited to an authenticated parent tree', () => {
  const h = host(), p = h.open('A'), child = h.open('B', 'A'), stranger = h.open('C')
  const task = message({ kind: 'agent-message', senderSessionId: 'A', form: 'relay' })
  const reply = message({ kind: 'subagent-settled', senderSessionId: 'B', form: 'notice' })
  child.step(1, task)
  assert.throws(() => child.send())
  p.step(1, message(owner))
  child.step(1, task)
  assert.equal(p.send().grant, child.send().grant)
  assert.equal(p.send().grant, child.send('auto-review').grant)
  stranger.step(1, message(owner), reply)
  assert.throws(() => stranger.send())
  child.event('turn/end')
  p.step(2, reply)
  p.send()
  h.allow.reset()
  p.step(3)
  assert.throws(() => p.send())
  child.step(1, task)
  assert.throws(() => child.send())
  p.step(1, message(owner))
  p.send()
})

test('DSH side conversations, delayed question answers and updates need a known local source', () => {
  const h = host(), root = h.open('root')
  root.step(1, message(owner))
  const side = h.open('note', 'root', 'side')
  side.step(1, message(owner))
  side.send()
  side.step(1, message({ ...owner, principal: 'other' }))
  assert.throws(() => side.send())
  root.event('tool/call', { name: 'ask_user_question', callId: 'ask' })
  root.event('turn/end')
  const answer = message({ kind: 'user-question-reply', callId: 'ask', outcome: 'answered' })
  root.step(1, answer)
  root.send()
  root.event('turn/end')
  root.step(1, answer)
  assert.throws(() => root.send())
})

test('DSH background work is tagged separately and cannot smuggle untrusted or unregistered input', () => {
  for (const kind of ['schedule', 'goal', 'session-auto-resume', 'tool-jobs']) {
    const s = host().open(kind)
    const item = message({ kind })
    s.step(1, item)
    assert.throws(() => s.send())
    s.event('agent/inbox/spliced', { target: 'next-turn', inserted: [item] })
    s.step(1, item)
    assert.equal(s.send().background, true)
    s.step(2)
    assert.equal(s.send('auto-review').background, true)
    s.event('turn/end')
    s.step(1, message(owner))
    assert.ok(!s.send().background)
    const foreign = message({ kind, principal: { kind: 'other' } })
    s.event('agent/inbox/spliced', { target: 'next-turn', inserted: [foreign] })
    s.step(1, foreign)
    assert.throws(() => s.send())
  }
})

test('an authenticated child may finish while its already-delivered message waits behind a parent tool', () => {
  const h = host(), p = h.open('A'), child = h.open('B', 'A')
  p.step(1, message(owner))
  child.step(1, message({ kind: 'agent-message', senderSessionId: 'A' }))
  const news = message({ kind: 'agent-message', senderSessionId: 'B' })
  p.event('agent/inbox/spliced', { target: 'next-step', inserted: [news] })
  child.event('turn/end')
  p.step(2, news, message({ kind: 'subagent-settled', senderSessionId: 'B' }))
  p.send()
  p.event('turn/end')
  p.step(1, news)
  assert.throws(() => p.send())
})

test('a schedule edit is injected into the next step, unlike a reminder that wakes a new turn', () => {
  const s = host().open('root')
  const notice = message({ kind: 'schedule' })
  s.event('agent/inbox/spliced', { target: 'next-step', inserted: [notice] })
  s.claim(1, [notice], message(owner))
  assert.ok(!s.send().background)
  s.step(2, notice)
  assert.throws(() => s.send())
  s.event('agent/inbox/spliced', { target: 'next-step', inserted: [notice] })
  s.step(1, notice)
  assert.throws(() => s.send())
})

test('the first authenticated relay can wait in a new child inbox until its parent is idle', () => {
  const h = host(), p = h.open('A'), child = h.open('B', 'A'), unrelated = h.open('C')
  p.step(1, message(owner))
  const main = p.send(), assignment = message({ kind: 'agent-message', senderSessionId: 'A' })
  for (const s of [child, unrelated]) s.event('agent/inbox/spliced', { target: 'next-turn', inserted: [assignment] })
  p.event('turn/end')
  child.step(1, assignment)
  assert.equal(child.send().grant, main.grant)
  unrelated.step(1, assignment)
  assert.throws(() => unrelated.send())
})

test('Timeline continuations match the owner edit, not an arbitrary unmarked user message', () => {
  const s = host().open('root')
  const item = { ...message({ kind: 'user' }), id: 'message1', content: [{ type: 'text', text: 'removed (tree1)' }] }
  const accept = () => {
    s.event('agent/inbox/spliced', { target: 'next-turn', inserted: [item] })
    s.step(1, item)
    return s.send()
  }
  const edit = { sessionId: s.id, callId: 'import1' }
  const prepare = id => s.event('plugin:timeline/import', { ...edit, continuation: { id } })
  prepare(item.id)
  assert.throws(accept)
  prepare('unrelated')
  s.event('plugin:timeline/import-ready', edit)
  assert.throws(accept)
  prepare(item.id)
  s.event('plugin:timeline/import-ready', edit)
  accept()
  s.event('turn/end')
  assert.throws(accept)
  s.event('plugin:timeline/remove', { sessionId: s.id, treeId: 'other' })
  assert.throws(accept)
  s.event('plugin:timeline/remove', { sessionId: s.id, treeId: 'tree1' })
  accept()
  s.event('turn/end')
  assert.throws(accept)
})
