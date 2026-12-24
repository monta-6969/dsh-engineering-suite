// record_intent（user.md 就地维护）回归：纯离线，只用系统临时目录。
// 覆盖：主控看到的原文（BOM / CRLF）与匹配文本的一致性、多匹配/过期片段拒绝、with 归一化写回。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const INTENT_URL = new URL('../src/modules/dispatch/intent.js', import.meta.url).href
const { applyIntentEdits, writeIntentFile, readConfirmedIntentRaw, readIntentFile } = await import(INTENT_URL)

const TMP_BASE = mkdtempSync(join(tmpdir(), 'dsh-intent-edit-'))
after(() => { try { rmSync(TMP_BASE, { recursive: true, force: true }) } catch { /* temp cleanup best effort */ } })

function tempFile(name, content) {
  const dir = mkdtempSync(join(TMP_BASE, `${name}-`))
  const file = join(dir, 'user.md')
  writeFileSync(file, content, 'utf8')
  return file
}

test('CRLF/BOM 的 user.md：照抄主控所见原文的多行 find 仍能命中，写回统一为无 BOM 的 LF', () => {
  const raw = '\uFEFF第一段确认事实。\r\n\r\n第二段需要更正：约束 A 为 10 mm，\r\n约束 B 为 20 mm。\r\n'
  const file = tempFile('crlf-multiline', raw)
  // 主控系统段注入的是 readConfirmedIntentRaw 的逐字原文（含 BOM/CRLF），模型照抄其中多行片段。
  const shown = readConfirmedIntentRaw(file)
  assert.ok(shown.includes('\r\n'), '前提：主控看到的原文保留 CRLF')
  const target = shown.slice(shown.indexOf('第二段'), shown.indexOf('第二段') + '第二段需要更正：约束 A 为 10 mm，\r\n约束 B 为 20 mm。'.length)
  assert.ok(target.includes('\r\n'), '前提：find 是照抄原文的多行片段')

  const replaced = writeIntentFile(file, {
    replace: [{ find: target, with: '第二段需要更正：约束 A 为 12 mm。' }],
  })
  assert.equal(replaced.ok, true, replaced.error)
  assert.equal(replaced.action, 'replace')
  const written = readFileSync(file, 'utf8')
  assert.equal(written, '第一段确认事实。\n\n第二段需要更正：约束 A 为 12 mm。\n')
  assert.equal(written.includes('\r'), false, '写回后不应残留 CR')
  assert.equal(written.charCodeAt(0) === 0xfeff, false, '写回后不应残留 BOM')
  assert.equal(readIntentFile(file), written)
})

test('CRLF 原文中重复出现的多行片段按归一化后文本判定歧义，不会误改第一处', () => {
  const raw = '重复段 A\r\n重复段 B\r\n\r\n重复段 A\r\n重复段 B\r\n'
  const file = tempFile('crlf-duplicate', raw)
  const res = writeIntentFile(file, {
    replace: [{ find: '重复段 A\r\n重复段 B', with: '唯一段' }],
  })
  assert.equal(res.ok, false)
  assert.match(res.error, /出现多次/)
  assert.equal(readFileSync(file, 'utf8'), raw, '歧义时不得改写文件')
})

test('过期/拼接的 find 仍以“找不到”拒绝且不改写文件（与 2026-12-22 日志同类，不是归一化缺陷）', () => {
  const raw = '子代理模型路由硬规则：严禁使用 DeepSeek；Gemini 仅限负责纯文案编辑与作为组长，\n所有 3D 操作统一交给 codex-local/gpt-6.3-astra。\n'
  const file = tempFile('stale-find', raw)
  // 模型把两句拼接成一句并不存在的原文：归一化只能统一换行/BOM，不能也不应把拼接文本当作原文。
  const stale = '子代理模型路由硬规则：严禁使用 DeepSeek；所有 3D 操作统一交给 codex-local/gpt-6.3-astra。'
  const res = writeIntentFile(file, { replace: [{ find: stale, with: '改写' }] })
  assert.equal(res.ok, false)
  assert.match(res.error, /replace\[0\] 找不到要就地修改的原文片段/)
  assert.equal(readFileSync(file, 'utf8'), raw)
})

test('with 中的 CRLF 归一化为 LF；append 与 replace 同时给出时按先替换后追加生效', () => {
  const current = '约束 A 为 10 mm。\n\n旧约束。\n'
  const res = applyIntentEdits(current, {
    replace: [{ find: '约束 A 为 10 mm。', with: '约束 A 为 12 mm。\r\n约束 C 为 30 mm。' }],
    append: '新增约束 D。',
  })
  assert.equal(res.ok, true, res.error)
  assert.equal(res.action, 'replace')
  assert.equal(res.text, '约束 A 为 12 mm。\n约束 C 为 30 mm。\n\n旧约束。\n\n新增约束 D。\n')
})
