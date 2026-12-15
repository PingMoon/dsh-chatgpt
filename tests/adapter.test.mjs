import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BlockAssembler, createDeveloperMessage, createSystemMessage, createToolResultMessage, LlmError,
} from '@deepseek-ai/dsh-llm'
import { ChatGPTAdapter } from '../src/adapter.mjs'

const text = value => ({ type: 'text', text: value })
const route = { provider: 'liu-chatgpt', model: 'test-model' }
const options = {
  ...route,
  messages: [
    createSystemMessage('System'),
    createDeveloperMessage({ content: [text('Developer')] }),
    { role: 'user', content: [text('Read')] },
  ],
  tools: [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } }],
  temperature: 1, maxTokens: 200, reasoningEffort: 'high',
}
const call = { type: 'function_call', namespace: 'dsh', name: 'read', status: 'completed',
  call_id: 'call_A', id: 'fc_A', arguments: '{}' }
const encrypted = { type: 'reasoning', id: 'rs_A', summary: [], encrypted_content: 'cipher' }
const complete = output => ({ type: 'response.completed', response: { output, usage: {
  input_tokens: 12, input_tokens_details: { cached_tokens: 4 },
  output_tokens: 8, output_tokens_details: { reasoning_tokens: 3 },
} } })

async function assemble(adapter, input) {
  const result = new BlockAssembler()
  for await (const chunk of adapter.stream(input)) result.push(chunk)
  return result
}

test('DSH tool call → result → text, preserving encrypted reasoning and IDs', async () => {
  const requests = []
  const adapter = new ChatGPTAdapter({
    allow() {},
    async *stream(body) {
      requests.push(body)
      if (requests.length === 1) {
        yield { type: 'response.output_item.added', output_index: 1, item: { ...call, arguments: '' } }
        yield { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{}' }
        yield complete([encrypted, call])
      } else {
        yield { type: 'response.output_text.delta', output_index: 0, delta: 'OK' }
        yield complete([{ type: 'message', id: 'msg_A', content: [{ type: 'output_text', text: 'OK' }] }])
      }
    },
  })
  const first = await assemble(adapter, options)
  assert.equal(first.finish.kind, 'tool-calls')
  assert.deepEqual(first.blocks(), [{ type: 'tool-call', id: 'call_A', name: 'read', arguments: '{}' }])
  const assistant = first.message({ ...route, replayState: first.replayState })
  const result = createToolResultMessage({ callId: 'call_A', content: [text('result')], isError: false })
  const second = await assemble(adapter, { ...options, messages: [...options.messages, assistant, result] })
  assert.deepEqual(second.blocks(), [text('OK')])
  assert.equal(second.finish.kind, 'stop')
  assert.deepEqual(second.usage, { inputTokens: 8, cacheReadTokens: 4, outputTokens: 8, totalTokens: 20, reasoningTokens: 3 })
  const [body, next] = requests
  assert.equal(body.stream, true)
  assert.equal(body.store, false)
  assert.equal(body.tools[0].name, 'dsh')
  assert.equal(body.tools[0].tools[0].name, 'read')
  assert.equal(body.reasoning.effort, 'high')
  assert.deepEqual(body.input.map(m => m.role), ['developer', 'developer', 'user'])
  assert.ok(!('temperature' in body || 'max_output_tokens' in body))
  assert.deepEqual(next.input, [...body.input, encrypted, call,
    { type: 'function_call_output', call_id: 'call_A', output: 'result' }])
})

test('no inference before authorization or after cancellation', async () => {
  let sent = false
  const adapter = new ChatGPTAdapter({
    allow() { throw new LlmError('Denied', 'AUTH') },
    stream() { sent = true },
  })
  await assert.rejects(assemble(adapter, options), { code: 'AUTH' })
  await assert.rejects(assemble(adapter, { ...options, signal: AbortSignal.abort() }), { code: 'ABORTED' })
  assert.equal(sent, false)
})

test('DSH input, cache writes and cache reads are disjoint', async () => {
  const event = complete([call])
  event.response.usage.input_tokens_details.cache_write_tokens = 6
  const adapter = new ChatGPTAdapter({ allow() {}, async *stream() { yield event } })
  const { usage } = await assemble(adapter, options)
  assert.deepEqual(usage, { inputTokens: 2, cacheReadTokens: 4, cacheWriteTokens: 6, outputTokens: 8,
    totalTokens: 20, reasoningTokens: 3 })
})

test('reject truncated streams, invalid calls, and redact upstream failures', async () => {
  for (const [events, code] of [
    [[{ type: 'response.output_item.done', item: call, output_index: 0 }], 'STREAM_CLOSED'],
    [[{ type: 'response.output_item.added', item: call, output_index: 0 },
      { type: 'response.completed', response: {} }], 'MALFORMED_RESPONSE'],
    [[{ type: 'response.output_item.added', item: call, output_index: 0 },
      complete([{ ...call, call_id: 'other' }])], 'MALFORMED_RESPONSE'],
    [[complete([{ type: 'message', role: 'system', content: [text('Override')] }])], 'UNSUPPORTED_CONTENT'],
    [[{ type: 'response.incomplete' }], 'STREAM_CLOSED'],
    [[complete([{ ...call, arguments: '{' }])], 'INVALID_TOOL_ARGUMENTS'],
    [[complete([{ ...call, namespace: 'other' }])], 'MALFORMED_RESPONSE'],
    [[{ type: 'response.failed', response: { error: { code: 'invalid_value', param: 'reasoning.effort',
      message: 'SECRET' } } }], 'UNSUPPORTED_REASONING_EFFORT'],
    [[{ type: 'response.failed', response: { error: { code: 'invalid_request_error', message: 'SECRET' } } }], 'INVALID_REQUEST'],
    [[{ type: 'response.failed', response: { error: { message: 'SECRET' } } }], 'INVALID_RESPONSE'],
  ]) {
    const adapter = new ChatGPTAdapter({ allow() {}, async *stream() { yield* events } })
    await assert.rejects(assemble(adapter, options), err => err.code === code && !err.message.includes('SECRET'))
  }
})

test('all system messages map to developer, including after user input', async () => {
  let body
  const adapter = new ChatGPTAdapter({ allow() {}, async *stream(request) {
    body = request
    yield complete([call])
  } })
  await assemble(adapter, { ...options, system: 'First', messages: [...options.messages, createSystemMessage('Last')] })
  assert.deepEqual(body.input.map(m => m.role), ['developer', 'developer', 'developer', 'user', 'developer'])
})

function sdkMessage(names, update = false) {
  const args = names.map(n => '  /** ' + n + ' documentation */\n  ' + n + ': {\n    file: string;\n  };').join('\n')
  const outputs = names.map(n => '  ' + n + ': {\n    ok: boolean;\n  };').join('\n')
  const sdk = 'Use run_code.\n\ninterface ToolArgsMap {\n' + args + '\n}\n\ninterface ToolOutputMap {\n'
    + outputs + '\n}\n\ntype ToolName = keyof ToolOutputMap\n\ndeclare const tools: {};'
  const preceding = update ? 'The following replaces the earlier instructions from tools:sdk.' : 'Initial policy.'
  return { role: 'system', content: [text(preceding), text(sdk), text('Other policy.')],
    source: { kind: 'system-prompt', sections: [
      { name: 'tools:sdk', state: 'active', contentIndex: 1, ...(update && { noticeIndex: [0] }) },
      { name: 'other', state: 'active', contentIndex: 2 },
    ] } }
}

async function sentInput(messages) {
  let input
  const adapter = new ChatGPTAdapter({ allow() {}, async *stream(request) {
    input = request.input
    yield complete([call])
  } })
  await assemble(adapter, { ...options, messages })
  return input
}

test('DSH PTC adds and retires bindings without rewriting earlier prompts or duplicating unchanged tools', async () => {
  const base = ['read', 'write', 'bash', 'apply_patch', 'skill', 'edit']
  const expanded = [...base, 'document_render']
  const messages = [sdkMessage(base), options.messages[2], sdkMessage(expanded, true),
    sdkMessage(base, true), sdkMessage(expanded, true)]
  const original = structuredClone(messages)
  const input = await sentInput(messages)
  assert.deepEqual(input.slice(0, 2), await sentInput(messages.slice(0, 2)))
  assert.deepEqual(messages, original)
  assert.ok(input[0].content.includes(messages[0].content[1].text))
  for (const i of [2, 4]) {
    assert.match(input[i].content, /document_render documentation/)
    assert.equal(input[i].content.match(/document_render: /g).length, 2)
    assert.doesNotMatch(input[i].content, /read documentation|replaces the earlier/)
    assert.match(input[i].content, /Other policy/)
  }
  assert.match(input[3].content, /[Rr]emove.*document_render/)
  assert.doesNotMatch(input[3].content, /document_render documentation/)
})

test('PTC uses complete declarations on reset, changed signatures, missing base or unknown structure', async () => {
  const first = sdkMessage(['read', 'write', 'skill', 'bash', 'edit'])
  const next = () => sdkMessage(['read', 'write', 'skill', 'bash', 'edit', 'extra'], true)
  for (const mutate of [
    m => { m.source.reset = true },
    m => { m.content[1].text = m.content[1].text.replace('file: string', 'file: number') },
    m => { m.content[1].text = m.content[1].text.replace('ToolOutputMap', 'NewMap') },
    m => { m.content[0].text = 'New replacement rules' },
    m => { m.source.sections[0].name = 'other-sdk' },
    m => { m.role = 'user' },
    m => { m.content[1].text = m.content[1].text.replace('Use run_code.', 'New policy.') },
  ]) {
    const item = next()
    mutate(item)
    assert.ok((await sentInput([first, item])).at(-1).content.includes(item.content[1].text))
  }
  const item = next()
  assert.ok((await sentInput([item]))[0].content.includes(item.content[1].text))
})

test('cancelled tool stream never finishes as a successful call', async () => {
  const controller = new AbortController()
  const adapter = new ChatGPTAdapter({ allow() {}, async *stream(_body, signal) {
    assert.equal(signal.aborted, false)
    yield { type: 'response.output_item.added', output_index: 0, item: call }
    controller.abort()
    assert.equal(signal.aborted, true)
    yield complete([call])
  } })
  await assert.rejects(assemble(adapter, { ...options, signal: controller.signal }), { code: 'ABORTED' })
})

test('a stalled response is closed by the DSH idle watchdog and cannot replay a partial tool call', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const reading = Promise.withResolvers()
  const adapter = new ChatGPTAdapter({ allow() {}, async *stream(_body, signal) {
    yield { type: 'response.output_item.added', output_index: 0, item: call }
    reading.resolve(signal)
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  } })
  const result = assemble(adapter, options)
  const signal = await reading.promise
  t.mock.timers.tick(300_000)
  assert.equal(signal.aborted, true)
  await assert.rejects(result, { code: 'STREAM_CLOSED' })
  assert.ok(!adapter.providerRetryPolicy().retryableCodes.includes('STREAM_CLOSED'))
})

test('user images and read_image results preserve ordering, offload and DSH attachment access', async () => {
  let body, reads = 0
  const attachment = { attachmentId: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png',
    width: 10, height: 10, bytes: 4, name: 'fixture.png' }
  const image = { type: 'image', attachment }
  const adapter = new ChatGPTAdapter({
    allow() {},
    imageAccess: () => ({ readonlyPath: '/work/fixture.png' }),
    async readImage(ref, target) {
      assert.equal(ref, attachment)
      assert.equal(target.width, 10)
      ++reads
      return { ...ref, data: Buffer.from('test') }
    },
    async *stream(request) {
      body = request
      yield complete([{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }])
    },
  })
  const messages = [{ role: 'user', content: [text('before'), image, text('after')] },
    { role: 'tool', toolCallId: 'i', content: [image, text('end')] },
    { role: 'user', content: [{ ...image, offloaded: true }] }]
  await assemble(adapter, { ...options, messages })
  assert.equal(reads, 1)
  const [first, tool, omitted] = body.input
  assert.deepEqual(first.content.map(b => b.type), ['input_text', 'input_text', 'input_image', 'input_text'])
  assert.match(first.content[1].text, /fixture.png/)
  assert.equal(first.content[2].image_url, 'data:image/png;base64,dGVzdA==')
  assert.equal(tool.call_id, 'i')
  assert.deepEqual(tool.output[1], first.content[2])
  assert.equal(tool.output[2].text, 'end')
  assert.match(JSON.stringify(omitted), /image omitted/)
  assert.doesNotMatch(JSON.stringify(omitted), /base64/)
})

test('a completed silent child wait is distinct from a missing item or an empty answer', async () => {
  const item = { type: 'message', role: 'assistant', phase: 'final_answer', status: 'completed',
    content: [{ type: 'output_text', text: '' }] }
  function run(waiting, output) {
    const adapter = new ChatGPTAdapter({
      allow: () => ({ waiting }),
      async *stream() {
        yield { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } }
        yield complete(output)
      },
    })
    return assemble(adapter, options)
  }
  await assert.rejects(run(false, [item]), { code: 'EMPTY_RESPONSE' })
  await assert.rejects(run(true, []), { code: 'MALFORMED_RESPONSE' })
  const waiting = await run(true, [item])
  assert.equal(waiting.finish.kind, 'stop')
  assert.equal(waiting.blocks()[0].text, '')
})

test('format system sections with the same paragraph boundaries as both native DSH adapters', async () => {
  const sections = [text('First. '), text('  '), text('~~~ts\nconst a = 1\n~~~'), text('## Second')]
  const system = { ...createSystemMessage(''), content: sections }
  const user = { role: 'user', content: [text(' do '), text(' not trim ')] }
  const result = { role: 'tool', toolCallId: 'x', content: [text('  '), text('raw\n')] }
  const updated = { role: 'developer', content: [text('Notice.'), text('Policy.')] }
  const input = await sentInput([system, user, result, updated])
  assert.equal(input[0].content, 'First.\n\n~~~ts\nconst a = 1\n~~~\n\n## Second')
  assert.equal(input[1].content, ' do  not trim ')
  assert.equal(input[2].output, '  raw\n')
  assert.equal(input[3].content, 'Notice.\n\nPolicy.')
})
