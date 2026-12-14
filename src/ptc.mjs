// DSH renderToolsSdk emits two sorted TypeScript maps. Only compact whole,
// unmodified members of both maps. Unknown formats keep the host's full text.
const replacement = 'The following replaces the earlier instructions from tools:sdk.'

function members(text) {
  const starts = [...text.matchAll(/^  (?:\/\*\* [^\n]* \*\/\n  )?([A-Za-z_$][\w$]*): /gm)]
  if (starts[0]?.index !== 0 || /^  "/m.test(text)) return
  const map = new Map()
  for (const [i, match] of starts.entries()) {
    const member = text.slice(match.index, starts[i + 1]?.index)
    if (map.has(match[1]) || !member.endsWith(';\n')) return
    map.set(match[1], member)
  }
  return map
}

function parse(text) {
  const [head, maps, extra] = text.split('\ninterface ToolArgsMap {\n')
  if (!maps || extra !== undefined) return
  const [inputs, rest, other] = maps.split('\n}\n\ninterface ToolOutputMap {\n')
  if (!rest || other !== undefined) return
  const [results, tail, more] = rest.split('\n}\n\ntype ToolName = keyof ToolOutputMap\n')
  if (!tail || more !== undefined) return
  const args = members(inputs + '\n'), outputs = members(results + '\n')
  if (!args || !outputs || [...args.keys()].join() !== [...outputs.keys()].join()) return
  return { head, tail, args, outputs }
}

function change(before, after) {
  if (!before || !after || before.head !== after.head || before.tail !== after.tail) return
  const adding = after.args.size > before.args.size
  const [large, small] = adding ? [after, before] : [before, after]
  const common = [...large.args.keys()].filter(key => small.args.has(key))
  if (common.join() !== [...small.args.keys()].join()) return
  if (common.some(k => large.args.get(k) !== small.args.get(k) || large.outputs.get(k) !== small.outputs.get(k))) return
  const keys = [...large.args.keys()].filter(k => !small.args.has(k))
  if (!keys.length) return
  const active = 'Active run_code bindings: ' + [...after.args.keys()].join(', ') + '.'
  if (!adding) return 'Remove these bindings from tools, ToolArgsMap and ToolOutputMap: ' + keys.join(', ') + '.\n' + active
  const added = map => keys.map(k => map.get(k)).join('')
  return 'Extend the existing run_code SDK. Keep all other instructions and bindings unchanged.\n'
    + '~~~ts\ninterface ToolArgsMap {\n' + added(after.args) + '}\n\ninterface ToolOutputMap {\n'
    + added(after.outputs) + '}\n~~~\n' + active
}

// Rebuild from this request alone. Never depend on server-side cache hits,
// another conversation, or history DSH may have removed during compaction.
export function* projectSdk(messages) {
  let previous
  for (const message of messages) {
    if (message.role !== 'system') { yield message; continue }
    const { source, content } = message
    if (source?.kind !== 'system-prompt' || !Array.isArray(source.sections)) {
      previous = undefined
      yield message
      continue
    }
    if (source.reset || source.complete) previous = undefined
    const sdk = source.sections.find(s => s.name === 'tools:sdk')
    if (!sdk) { yield message; continue }
    const next = sdk.state === 'active' ? content[sdk.contentIndex]?.text : undefined
    const notice = sdk.noticeIndex?.[0]
    if (previous && next && sdk.noticeIndex?.length === 1 && content[notice]?.text === replacement) {
      const delta = change(parse(previous), parse(next))
      if (delta && delta.length < next.length) {
        const blocks = content.map((b, i) => i === sdk.contentIndex ? { type: 'text', text: '\n\n' + delta + '\n\n' } : b)
        yield { ...message, content: blocks.filter((_, i) => i !== notice) }
        previous = next
        continue
      }
    }
    previous = next
    yield message
  }
}
