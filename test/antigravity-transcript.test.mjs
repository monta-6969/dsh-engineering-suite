import test, { after } from 'node:test'
import { registerHooks } from 'node:module'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const file = join(homedir(), '.dsh/profiles/desktop/node_modules/dsh-bundle-antigravity-acp/dist/session/transcript.js')
// The desktop provides host dependencies through its loader. Use the suite's
// actual DSH peer for a standalone Node run outside the Electron loader.
const hooks = registerHooks({ resolve(specifier, context, next) {
  return next(specifier, specifier === '@deepseek-ai/dsh-llm' ? { ...context, parentURL: import.meta.url } : context)
} })
after(() => hooks.deregister())
const message = (role, text) => ({ role, content: [{ type: 'text', text }] })
const first = message('user', '首轮提问')
const second = message('user', '第二个问题')
const tool = { ...message('tool', '工具读数'), toolCallId: 'cad-1' }
const history = [first, message('assistant', '第一轮回答'), second]
for (const [label, messages, active] of [
  ['首轮', [first], '首轮提问'],
  ['多轮', history, '第二个问题'],
  ['轮中工具续跑', [...history, message('assistant', '读取'), tool], null],
  ['工具后跟 system', [...history, tool, message('system', '工作区')], null],
  ['工具后有新请求', [first, tool, second], '第二个问题'],
]) {
  test('Antigravity 冷重放 · ' + label, { skip: !existsSync(file) && '未安装桌面 ACP' }, async () => {
    const { buildFullPrompt, CURRENT_REQUEST_OPEN } = await import(pathToFileURL(file))
    const blocks = await buildFullPrompt('', messages, [], {})
    const current = blocks.filter(b => b.text.startsWith(CURRENT_REQUEST_OPEN))
    assert.equal(current.length, active ? 1 : 0)
    if (active) {
      assert.ok(blocks.at(-1).text.includes(active))
      assert.equal(blocks.at(-1), current[0])
    } else {
      const text = blocks.map(b => b.text).join('\n')
      assert.equal(text.split('第二个问题').length - 1, 1)
      assert.ok(text.includes('工具读数'))
    }
  })
}
