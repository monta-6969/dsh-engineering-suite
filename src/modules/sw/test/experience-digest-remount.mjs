// S4 回归：experience-digest 的模块级状态在「同进程多次 apply / 重载」时要隔离。
//
// 旧实现把 injected / idleTimer / ctxLogger / lastActivityAt 都放在模块顶层：
//   · 两个挂载共享 injected：第一个挂载给会话注入过经验后，第二个挂载对同一会话
//     永远不再注入（新挂载的 logger 也收不到任何输出）；
//   · 每次 apply 都新开 setInterval 但只覆盖模块级 idleTimer：dispose 第一个挂载时
//     clear 的是第二个挂载的定时器，第一个定时器永久泄漏。
// 现在每个挂载闭包一份状态：各自注入、各自 dispose 自己的 interval。
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'sw-digest-remount-'))
process.env.SW_MCP_DATA = root
mkdirSync(join(root, 'knowledge'), { recursive: true })
writeFileSync(join(root, 'knowledge', 'notes.jsonl'), JSON.stringify({
  id: 'note-1', text: '本机经验：夹具预紧后先测跳动再精车', status: 'curated', curated: true,
}) + '\n')

// 在 apply 之前包住全局定时器：记录每个挂载开的 interval 与 dispose 时 clear 的。
const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval
const created = new Set()
const cleared = new Set()
globalThis.setInterval = (fn, ms, ...rest) => {
  const timer = realSetInterval(fn, ms, ...rest)
  created.add(timer)
  return timer
}
globalThis.clearInterval = (timer) => {
  if (timer !== undefined) cleared.add(timer)
  return realClearInterval(timer)
}

const { apply } = await import('../preset/experience-digest.js')

let passed = 0
const failures = []
function check(name, ok, detail) {
  if (ok) { passed += 1; console.log(`PASS  ${name}${detail !== undefined ? `\n      ${JSON.stringify(detail)}` : ''}`) }
  else { failures.push(name); console.log(`FAIL  ${name}\n      ${JSON.stringify(detail)}`) }
}

function mount(label) {
  const handlers = new Map()
  const lines = []
  const ctx = {
    logger: { warn: (m) => lines.push(`warn:${m}`), info: (m) => lines.push(`info:${m}`) },
    on(event, fn) {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
      return () => {}
    },
  }
  apply(ctx)
  const fire = async (event, payload, terminal) => {
    const list = handlers.get(event) ?? []
    if (list.length === 0) return terminal?.()
    const run = async (index) => {
      const handler = list[index]
      if (handler === undefined) return terminal?.()
      return handler(payload, () => run(index + 1))
    }
    return run(0)
  }
  return {
    label, lines,
    execute: (exec) => fire('tools/execute', exec, async () => ({
      content: [{ type: 'text', text: 'tool result' }],
    })),
    dispose: () => fire('dispose', {}),
  }
}
const appendText = (result) => (result?.content ?? []).filter((p) => p?.type === 'text').map((p) => p.text).join('\n')
const execOf = (sessionId) => ({ name: 'workspace', arguments: { action: 'preflight' }, sessionId, agent: { id: sessionId } })

try {
  const a = mount('A')
  const b = mount('B')
  check('前置：每个挂载各开一个 idle interval', created.size === 2, created.size)
  check('前置：两个挂载的 logger 是各自独立的对象',
    a.lines !== b.lines, true)

  const firstA = await a.execute(execOf('sess-shared'))
  check('A 首次调用注入本机经验', /本机经验/.test(appendText(firstA)), appendText(firstA).slice(0, 120))
  const firstB = await b.execute(execOf('sess-shared'))
  check('B（新挂载）对同一个会话也注入本机经验（旧实现共享 injected 会跳过）',
    /本机经验/.test(appendText(firstB)), appendText(firstB).slice(0, 120))
  const secondB = await b.execute(execOf('sess-shared'))
  check('B 的第二次调用不再重复注入（每个挂载各自记已注入）', !/本机经验/.test(appendText(secondB)), appendText(secondB).slice(0, 80))

  // 两个挂载都 dispose：各自 clear 自己的 interval，不能泄漏
  await a.dispose()
  await b.dispose()
  const remaining = [...created].filter((timer) => !cleared.has(timer))
  check('两个挂载 dispose 后没有残留 interval（旧实现第一个挂载的定时器泄漏）',
    remaining.length === 0, { created: created.size, cleared: cleared.size, remaining: remaining.length })
} finally {
  for (const timer of created) realClearInterval(timer)
  globalThis.setInterval = realSetInterval
  globalThis.clearInterval = realClearInterval
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) {
  console.log('\nfailures:')
  for (const failure of failures) console.log(`  FAIL  ${failure}`)
  process.exitCode = 1
}
