import test from 'node:test'
import assert from 'node:assert/strict'
import { createTurnGuard } from '../src/index.mjs'

const owner = { kind: 'user', rpcId: 'local' }
const message = source => ({ role: 'user', source })
function host() {
  const sessions = new Map(), events = {}
  const allow = createTurnGuard({ sessions, on(event, cb) { events[event] = cb } })
  function open(id, parentSession, origin = 'subagent') {
    const session = { id, header: parentSession ? { parentSession, origin } : {} }
    sessions.set(id, session)
    let signal
    return {
      id,
      step(step, ...messages) {
        if (step === 1) signal = new AbortController().signal
        events['agent/pre-step']({ agent: { session }, signal, step, messages }, () => {})
      },
      event(type, data = {}) { events['session/event'](session, { type, data }) },
      send(purpose) { return allow({ sessionId: id, signal: purpose ? new AbortController().signal : signal, purpose }) },
    }
  }
  return { open, allow }
}

test('local prompt, permission changes, tool reminders and asynchronous DSH review use the same grant', () => {
  const h = host(), s = h.open('root')
  s.step(1, message({ kind: 'user-approval' }), message(owner))
  const main = s.send()
  for (const purpose of ['auto-review', 'session-title', 'timeline-report']) assert.equal(s.send(purpose).grant, main.grant)
  for (const kind of ['working-directory', 'plan-mode', 'repeat-tool-reminder', 'tool-jobs', 'timeline-priority']) {
    s.step(2, message({ kind, form: 'notice' }))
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

test('local plan input is attributed during command execution and cannot be reused', () => {
  const s = host().open('root')
  const note = message({ kind: 'plan-mode', form: 'notice' }), task = message({ kind: 'user' })
  s.event('command/run', { commandId: 'p', name: 'plan', source: { kind: 'user' } })
  s.event('agent/inbox/spliced', { inserted: [note, task] })
  s.event('command/done', { commandId: 'p' })
  s.step(1, note, task)
  s.send()
  s.event('turn/end')
  for (const m of [task, message({ kind: 'user' })]) {
    s.step(1, m)
    assert.throws(() => s.send())
  }
  s.step(1, note, message(owner))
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
  s.step(1, notice, message(owner))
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
