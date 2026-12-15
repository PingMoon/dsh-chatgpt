import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { LlmError } from '@deepseek-ai/dsh-llm'

const wakeups = new Set(['schedule', 'goal', 'session-auto-resume', 'tool-jobs'])
const owner = source => source?.kind === 'user' && source.principal === undefined

export function createTurnGuard(ctx) {
  let sessions = new WeakMap()
  const lookup = id => id && ctx.sessions.get(id)
  const state = session => {
    if (!sessions.has(session)) sessions.set(session, { pending: new WeakMap() })
    return sessions.get(session)
  }

  // DSH releases a finished child before delivering its result to the parent.
  ctx.on('subagent/start', ({ parentSessionId, id }) => {
    const parent = sessions.get(lookup(parentSessionId))
    if (parent?.signal && id) (parent.children ??= new Set()).add(id)
  })

  ctx.on('session/event', (session, { type, data }) => {
    const s = state(session)
    if (type === 'turn/start' || type === 'turn/end') {
      s.contextCount = 0
      s.signal = s.agent = s.denial = undefined
    }
    if (s.signal && (type === 'tool/call' || type === 'tool/ptc-dispatch-start') && data.name === 'ask_user_question') {
      (s.questions ??= new Set()).add(data.subCallId ?? data.callId)
    }
    // /plan and /goal enqueue a plain user message before command/done. The claimed
    // message is the same object, even when the command finishes before pre-step.
    if (type === 'command/run' && owner(data.source) && data.commandId &&
        ['plan', 'goal', 'compact'].includes(data.name)) s.command = data
    // Timeline owner edits also enqueue plain user messages. Match the immediately
    // preceding receipt and its continuation id (or tree id for removals) once.
    const edit = s.timeline
    s.timeline = undefined
    if (data?.sessionId === session.id) {
      if (type === 'plugin:timeline/import' && data.callId && data.continuation?.id)
        s.timeline = { callId: data.callId, pendingId: data.continuation.id }
      if (type === 'plugin:timeline/import-ready' && edit?.pendingId && data.callId === edit.callId)
        s.timeline = { messageId: edit.pendingId }
      if (type === 'plugin:timeline/remove' && data.treeId) s.timeline = { treeId: data.treeId }
    }
    if (type === 'agent/inbox/spliced') {
      // AgentLoop.Inbox.claim drains next-step first, then at most one next-turn
      // prompt. Read the actual claim, including restored items, never a canceled splice.
      if (data.target === 'next-step' && data.removedCount && !data.outcome) s.contextCount = data.removedCount
      for (const m of data.inserted) {
        const source = m.source
        if (owner(source) && !source.rpcId && ['plan', 'goal'].includes(s.command?.name)) s.pending.set(m, 'command')
        if (edit && data.target === 'next-turn' && data.inserted.length === 1 && owner(source) && !source.rpcId &&
            ((edit.messageId && m.id === edit.messageId) ||
             (edit.treeId && m.content?.length === 1 && m.content[0].text?.includes('(' + edit.treeId + ')'))))
          s.pending.set(m, 'command')
        if (data.target === 'next-turn' && wakeups.has(source?.kind)) s.pending.set(m, 'background')
        // Record the sender's grant at delivery. It can go idle before the recipient starts.
        if (source?.kind === 'agent-message' || source?.kind === 'team-message') {
          const id = source.senderSessionId ?? source.senderId
          const from = sessions.get(lookup(id))
          const parent = session.header.origin === 'subagent' && id === session.header.parentSession
          if (from?.signal && !from.signal.aborted && (s.task === from.task || (parent && !s.task))) s.pending.set(m, from.task)
        }
      }
    }
    if (type === 'command/done' && s.command?.commandId === data.commandId) s.command = undefined
    if (type === 'compaction/start') {
      const manual = s.command?.name === 'compact' && s.command.commandId === data.sourceCommandId
      s.compacting = manual ? (s.task ?? { grant: {} }) : s.signal && s.task
    }
    if (type === 'compaction/end') s.compacting = undefined
  })

  // Inspect the claimed inbox, before hooks append user-role snapshots to the history.
  ctx.on('agent/pre-step', ({ agent, step, messages, signal }, next) => {
    const { session } = agent
    const s = state(session)
    const contextCount = s.contextCount ?? 0
    s.contextCount = 0
    const child = session.header.origin === 'subagent'
    if (step !== 1 && (!s.task || !s.signal || s.signal.aborted || (s.signal !== signal && s.agent !== agent))) {
      s.signal = undefined
      return next()
    }
    let task = step === 1 ? undefined : s.task
    s.denial = undefined
    for (const [index, msg] of messages.entries()) {
      const source = msg.source
      if (source?.principal !== undefined) {
        s.denial = '其他参与者的消息不能使用本机 ChatGPT 套餐。请由本人在本机主会话发起。'
        task = undefined
        break
      }
      if (!source?.kind) { task = undefined; break }
      const { kind } = source
      const pending = s.pending.get(msg)
      s.pending.delete(msg)
      if (step === 1 && !child && pending === 'background') {
        task = { grant: s.task?.grant ?? {}, background: true }
        continue
      }
      if (kind === 'user-question-reply' && source.outcome === 'answered' && source.callId &&
          s.questions?.delete(source.callId) && s.task) {
        task ??= s.task
        continue
      }
      if ((['user', 'retry'].includes(kind) && source.rpcId) || pending === 'command') {
        if (step === 1 && !child) task ??= s.task?.background ? { grant: s.task.grant } : s.task ?? { grant: {} }
        if (step === 1 && child) task ??= s.task ?? sessions.get(lookup(session.header.parentSession))?.task
        continue
      }
      if (kind === 'subagent-settled' && s.task && s.children?.delete(source.senderSessionId)) {
        task ??= s.task
        continue
      }
      if (kind === 'agent-message' || kind === 'team-message') {
        if (pending?.grant && (!s.task || pending === s.task) && (!task || task === pending)) {
          task = pending
          continue
        }
        const sender = lookup(kind === 'team-message' ? source.senderId : source.senderSessionId)
        const from = sessions.get(sender)
        const parent = child && sender && sender.id === session.header.parentSession
        if (from?.task && from.signal && (parent || s.task === from.task)) {
          task ??= from.task
          if (parent) (from.children ??= new Set()).add(session.id)
          if (task === from.task) continue
        }
      }
      // Steering shares this queue with native tool results, snapshots and instructions.
      // Data can accompany a grant, but can never create one or impersonate a sender.
      if (index < contextCount && source.form !== 'relay' && !source.senderId && !source.senderSessionId &&
          !['user', 'retry', 'user-question-reply', 'subagent-settled', 'agent-message', 'team-message',
            'goal', 'session-auto-resume'].includes(kind)) continue
      task = undefined
      break
    }
    if (!task) s.children = s.questions = undefined
    s.task = task
    s.agent = task && agent
    s.signal = task && signal
    return next()
  }, { prepend: true })

  function cacheWorkspace(session) {
    const { cwd, origin, parentSession, isSeeded, delegationDepth = 0 } = session.header
    if (origin || parentSession || isSeeded !== false || delegationDepth !== 0 ||
        typeof cwd !== 'string' || !isAbsolute(cwd)) return
    // The header keeps the original directory, even after a host or directory change.
    try {
      const directory = ctx.get?.('workingDirectory')
      if (typeof directory?.host === 'function' && directory.get?.(session) === cwd &&
          directory.host(session) === undefined) return cwd
    } catch {
      // A detached workspace projection must not block a normal session request.
      return undefined
    }
  }

  function cacheHints(session, s, task) {
    return { cacheKey: s.cacheKey, cacheWorkspace: task.background ? undefined : cacheWorkspace(session) }
  }

  function allow({ purpose, sessionId, signal, provider, model }) {
    const session = lookup(sessionId)
    const s = sessions.get(session)
    if (signal && session?.header && s && (session.header.origin !== 'side' || session.header.parentSession)) {
      if (purpose === 'compaction' && s.compacting) {
        // DSH replays the routed prefix, but the summary may use a different default effort.
        const config = s.cacheKey && session.requestHeader?.()?.config
        if (!config || config.provider !== provider || config.model !== model) return s.compacting
        return { ...s.compacting, ...cacheHints(session, s, s.compacting), cacheEffort: config.reasoningEffort }
      }
      if (s.signal && !s.signal.aborted && s.task) {
        if (!purpose && (s.signal === signal || ctx.get?.('agents')?.currentInitiator() === s.agent)) {
          // Keep session identity private even when two root sessions share a cache key.
          s.cacheKey ??= randomUUID()
          return { ...s.task, waiting: Boolean(s.children?.size), ...cacheHints(session, s, s.task) }
        }
        if (['auto-review', 'session-title', 'timeline-report'].includes(purpose)) return s.task
      }
    }
    throw new LlmError(s?.denial ?? 'ChatGPT 未找到本机主会话或关联任务的授权。请检查任务来源或登录状态。', 'UNSUPPORTED_OPTION')
  }
  allow.reset = () => { sessions = new WeakMap() }
  return allow
}
