import { createHash } from 'node:crypto'
import { LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'

const PROVIDER = 'liu-chatgpt'
const NAMESPACE = 'dsh'

function wireName(name) {
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(name)) return name
  return 'tool_' + createHash('sha256').update(name).digest('hex').slice(0, 24)
}

function history({ messages, system, model }) {
  const input = system ? [{ role: 'developer', content: system }] : []
  for (const { role, content, source, toolCallId, isError } of messages) {
    if (content.some(b => b.type === 'image' || b.type === 'file')) {
      throw new LlmError('ChatGPT 插件当前仅支持文本和本地工具。', 'UNSUPPORTED_CONTENT')
    }
    if (role !== 'assistant') {
      const text = content.filter(b => b.type === 'text').map(b => b.text).join('')
      if (role === 'tool') {
        input.push({ type: 'function_call_output', call_id: toolCallId, output: isError ? 'Error: ' + text : text })
      } else if (text) {
        input.push({ role: role === 'system' ? 'developer' : role, content: text })
      }
      continue
    }
    const replay = source?.provider === PROVIDER && source.model === model ? source.replayState?.blocks : undefined
    for (const [index, block] of content.entries()) {
      const meta = replay?.[index]
      for (const item of meta?.reasoning ?? []) {
        if (item.type === 'reasoning' && item.encrypted_content) input.push(item)
      }
      const identity = meta?.id ? { id: meta.id, status: 'completed' } : {}
      if (block.type === 'tool-call') {
        input.push({ type: 'function_call', ...identity, call_id: block.id, namespace: NAMESPACE,
          name: wireName(block.name), arguments: block.arguments })
      } else if (block.type === 'text' && block.text) {
        input.push(meta?.id
          ? { type: 'message', ...identity, role, ...(meta.phase ? { phase: meta.phase } : {}),
              content: [{ type: 'output_text', text: block.text, annotations: [] }] }
          : { role, content: block.text })
      }
    }
  }
  return input
}

function request(options, names) {
  const body = { model: options.model, input: history(options), stream: true, store: false }
  const effort = options.reasoningEffort === 'off' ? 'none' : options.reasoningEffort
  if (effort) body.reasoning = { effort }
  if (effort !== 'none') body.include = ['reasoning.encrypted_content']
  if (options.tools?.length) {
    const tools = options.tools.map(({ name, description, parameters }) => {
      const alias = wireName(name)
      if (names.has(alias)) throw new LlmError('工具名称重复，请检查已启用的工具。', 'INVALID_REQUEST')
      names.set(alias, name)
      return { type: 'function', name: alias, description, parameters, strict: false }
    })
    body.tools = [{ type: 'namespace', name: NAMESPACE, description: 'Local DSH tools', tools }]
  }
  return body
}

function failure(error, signal) {
  if (signal?.aborted || error?.name === 'AbortError') return new LlmError('请求已取消。', 'ABORTED')
  if (error instanceof LlmError) return error
  if (error?.code === 'context_length_exceeded') return new LlmError('会话超过模型上下文长度，请压缩后重试。', 'CONTEXT_WINDOW_EXCEEDED')
  if (error?.status === 401) return new LlmError('请重新登录 ChatGPT。', 'AUTH')
  if (error?.status === 403) return new LlmError('当前账号无权使用该服务。', 'AUTH')
  if (error?.code === 'subscription_sharing_usage_limit_exceeded' || error?.code === 'insufficient_quota') {
    return new LlmError('已达到套餐或应用的使用上限，请在设置 → 模型 → ChatGPT 中管理用量。', 'QUOTA')
  }
  if (error?.status === 429 || error?.code === 'rate_limit_exceeded') return new LlmError('请求过于频繁，请稍后重试。', 'RATE_LIMIT')
  // SDK errors can contain headers, prompt fragments and credentials. Never attach the original cause.
  return new LlmError('ChatGPT 请求失败，请检查连接和账号状态。', 'INVALID_RESPONSE')
}

function usageOf(usage) {
  const { input_tokens: input, output_tokens: output } = usage
  const cached = usage.input_tokens_details?.cached_tokens ?? 0
  if (![input, output, cached].every(n => Number.isSafeInteger(n) && n >= 0) || cached > input) return
  return { inputTokens: input - cached, cacheReadTokens: cached, outputTokens: output,
    totalTokens: input + output, reasoningTokens: usage.output_tokens_details?.reasoning_tokens ?? 0 }
}

function callBlock(item, names) {
  const name = names.get(item.name)
  if (!name || typeof item.call_id !== 'string' || !item.call_id || (item.namespace != null && item.namespace !== NAMESPACE) ||
      (item.status && item.status !== 'completed') || typeof item.arguments !== 'string') {
    throw new LlmError('收到未知或未完成的工具调用。', 'MALFORMED_RESPONSE')
  }
  let args
  try { args = JSON.parse(item.arguments) } catch {}
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new LlmError('工具参数必须是 JSON 对象。', 'INVALID_TOOL_ARGUMENTS')
  }
  return { type: 'tool-call', id: item.call_id, name, arguments: item.arguments }
}

// Deltas are previews. Only completed output may commit calls for the DSH tool executor.
async function* chunks(events, names, signal) {
  const open = new Map()
  const done = []
  for await (const event of events) {
    signal?.throwIfAborted()
    const { type, output_index: index } = event
    if (type === 'error' || type === 'response.failed') throw failure(event.response?.error ?? event, signal)
    if (type === 'response.incomplete') throw new LlmError('ChatGPT 回复不完整，已停止执行。', 'STREAM_CLOSED')
    if (type === 'response.output_item.done') done[index] = event.item
    if (type === 'response.output_item.added' && ['message', 'function_call'].includes(event.item.type)) {
      open.set(index, event.item)
      yield { type: 'block-start', index, blockType: event.item.type === 'message' ? 'text' : 'tool-call' }
    }
    if (type === 'response.output_text.delta' || type === 'response.function_call_arguments.delta') {
      const tool = type === 'response.function_call_arguments.delta'
      const item = open.get(index)
      if (tool && (!item?.call_id || !names.has(item.name))) continue
      if (!item) {
        open.set(index, { type: 'message' })
        yield { type: 'block-start', index, blockType: 'text' }
      }
      yield tool
        ? { type: 'tool-call-delta', index, id: item.call_id, name: names.get(item.name), argumentsDelta: event.delta }
        : { type: 'text-delta', index, text: event.delta }
    }
    if (type !== 'response.completed') continue
    const { output = done, status } = event.response
    if (status && status !== 'completed') throw failure(event.response.error, signal)
    const blocks = new Map()
    const ids = new Set()
    let reasoning = []
    for (const [i, item] of output.entries()) {
      const prior = open.get(i)
      if ((prior && prior.type !== item.type) || (prior?.call_id && prior.call_id !== item.call_id) ||
          (prior?.name && prior.name !== item.name) || (prior?.id && prior.id !== item.id)) {
        throw new LlmError('ChatGPT 最终回复与流式内容不一致。', 'MALFORMED_RESPONSE')
      }
      if (item.type === 'reasoning') {
        if (item.id && item.encrypted_content) reasoning.push({ type: 'reasoning', id: item.id, summary: item.summary ?? [],
          encrypted_content: item.encrypted_content })
        continue
      }
      let block
      if (item.type === 'function_call') {
        block = callBlock(item, names)
        if (ids.has(block.id)) throw new LlmError('工具调用 ID 重复。', 'MALFORMED_RESPONSE')
        ids.add(block.id)
      } else if (item.type === 'message' && (!item.role || item.role === 'assistant')) {
        const text = item.content.map(p => p.text ?? p.refusal ?? '').join('')
        if (!text) continue
        block = { type: 'text', text }
      } else {
        throw new LlmError('ChatGPT 返回了不支持的内容。', 'UNSUPPORTED_CONTENT')
      }
      if (!open.has(i)) {
        open.set(i, item)
        yield { type: 'block-start', index: i, blockType: block.type }
      }
      yield { type: 'block-end', index: i, block }
      blocks.set(i, { ...(item.id ? { id: item.id } : {}), ...(item.phase ? { phase: item.phase } : {}), reasoning })
      reasoning = []
    }
    if (open.size !== blocks.size) throw new LlmError('ChatGPT 最终回复缺少已开始的内容。', 'MALFORMED_RESPONSE')
    if (!blocks.size) throw new LlmError('ChatGPT 没有返回答案。', 'EMPTY_RESPONSE')
    const usage = usageOf(event.response.usage ?? {})
    if (usage) yield { type: 'usage', usage }
    signal?.throwIfAborted()
    yield { type: 'finish', reason: { kind: ids.size ? 'tool-calls' : 'stop' },
      replayState: { response: {}, blocks: Array.from(open.keys(), key => blocks.get(key)) } }
    return
  }
  signal?.throwIfAborted()
  throw new LlmError('ChatGPT 连接在回复完成前中断。', 'STREAM_CLOSED')
}

export class ChatGPTAdapter extends LlmAdapter {
  constructor(provider) {
    super()
    this.provider = provider
  }

  providerInfo() {
    return { id: PROVIDER, name: 'ChatGPT' }
  }

  providerRetryPolicy() {
    return resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, PROVIDER)
  }

  async listModels(_provider, signal) {
    try {
      const models = await this.provider.models(signal)
      return models.map(model => ({ ...model, provider: PROVIDER, inputModalities: ['text'] }))
    } catch (error) {
      throw failure(error, signal)
    }
  }

  async resolveModel(provider, id, signal) {
    const model = (await this.listModels(provider, signal)).find(m => m.id === id)
    if (!model) throw new LlmError('请前往设置 → 模型 → ChatGPT 登录或刷新模型，或选择其他模型。', 'UNKNOWN_MODEL')
    return model
  }

  async *stream(options) {
    const { signal } = options
    try {
      signal?.throwIfAborted()
      this.provider.allow(options)
      const names = new Map()
      const events = await this.provider.stream(request(options, names), signal)
      yield* chunks(events, names, signal)
    } catch (error) {
      throw failure(error, signal)
    }
  }
}
