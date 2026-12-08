import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { apply } from '../preset-prompt.js'
import { getSharedState } from '../shared-state.js'

const ORDERS = {
  HARNESS_IDENTITY: -1000,
  DEPLOYMENT_PERSONA_PREFIX: 0,
  DEPLOYMENT_PERSONA_SUFFIX: 10200,
  HARNESS_SOURCE: 10000,
  WEB_SURFACE: 10100,
  DELIVERABLE_FILE_REFERENCES: 9000,
  TEAM_POLICY: 600,
  TOOL_PWSH: 1000,
}

function delegationTool(choice) {
  return {
    parameters: {
      type: 'object',
      properties: {
        agent_preset: {
          type: 'string',
          enum: choice.ids,
          description: `Agent preset for this child. Omit to use ${choice.defaultId}.`,
        },
      },
    },
  }
}

function boot({ role, throwForKey = null, unknown = [], subagent, presets = [] } = {}) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-preset-'))
  process.env.DSH_PROFILE_DIR = profileDir

  const sections = new Map()
  const denied = []
  const handlers = new Map()
  const calls = []
  const guards = []
  const registeredTools = new Map()
  const tools = {
    restrict({ deny }) {
      calls.push([...deny])
      const bad = deny.filter((name) => unknown.includes(name))
      if (bad.length > 0) {
        const named = bad.map((name) => `"${name}"`).join(', ')
        throw new Error(`tools.restrict() names unknown global tool ${named}; known global tools: read, write`)
      }
      denied.push(...deny)
    },
    guard(fn) {
      guards.push(fn)
      return () => {
        const at = guards.indexOf(fn)
        if (at >= 0) guards.splice(at, 1)
      }
    },
    register(def, options) {
      registeredTools.set(def.name, { def, options })
      return () => registeredTools.delete(def.name)
    },
    get(name) {
      return name === 'subagent' && subagent !== undefined ? delegationTool(subagent) : undefined
    },
  }
  const ctx = {
    systemPrompt: {
      getSectionOrder(key) {
        if (key === throwForKey) throw new Error(`unknown section order ${key}`)
        return ORDERS[key] ?? 0
      },
      section(definition) {
        sections.set(definition.name, definition)
        return () => sections.delete(definition.name)
      },
    },
    tools,
    get(name) {
      return name === 'agentPresets' ? { list: async () => presets } : undefined
    },
    effect(fn) {
      return fn()
    },
    on(name, handler) {
      if (!handlers.has(name)) handlers.set(name, [])
      handlers.get(name).push(handler)
      return () => {}
    },
    logger: { info() {}, warn() {}, error() {} },
  }
  apply(ctx, role === undefined ? undefined : { role })
  const emitEvent = (session, event) => {
    for (const h of handlers.get('session/event') || []) h(session, event)
  }
  const turn = () => emitEvent({}, { type: 'turn/start' })
  const check = (name, args, agent) => {
    for (const guard of guards) {
      const denial = guard({ name, arguments: args, agent })
      if (denial !== undefined) return typeof denial === 'string' ? denial : denial.reason
    }
    return undefined
  }
  return {
    profileDir,
    dataDir: path.join(profileDir, 'composite-prompt'),
    sections,
    denied,
    calls,
    turn,
    emitEvent,
    guards,
    registeredTools,
    check,
  }
}

async function flush() {
  for (let index = 0; index < 6; index += 1) await Promise.resolve()
}

test('lead: renders dispatch brief + reusable fragment catalog and teaches composite-blank / composite-ro routing', () => {
  const { sections } = boot({ role: 'lead' })
  const lead = sections.get('composite:lead')
  assert.ok(lead !== undefined)
  assert.equal(lead.order, 10)
  assert.match(lead.text, /# Dispatch and Engineering Deputy Layer/)
  assert.match(lead.text, /composite-blank/)
  assert.match(lead.text, /composite-ro/)
  assert.match(lead.text, /dispatch_plan/)
  assert.match(lead.text, /deepseek-v4\.1-flash/)
  assert.match(lead.text, /gemini-4-neon/)
  assert.match(lead.text, /never kill `progressing` children/)
  assert.match(lead.text, /Never wait twice in a row on the same child/)
  assert.match(lead.text, /Decision Packet/)
  assert.match(lead.text, /freecad-draft/)
  assert.match(lead.text, /NEVER build or overwrite `\.draftboard`/)

  const fragCatalog = sections.get('composite:fragments')
  assert.ok(fragCatalog !== undefined)
  const fragText = fragCatalog.text()
  assert.match(fragText, /`base_ptc`/)
  assert.match(fragText, /`coder`/)
  assert.match(fragText, /`cad_strict`/)
  assert.equal(sections.get('composite:blank'), undefined)
  assert.equal(sections.get('composite:readonly'), undefined)
})

test('blank whiteboard: ultra-lean base shell + parent Ticket dynamically injects fragments, rolePrompt & tool visibility via when()', () => {
  const b = boot({ role: 'blank' })
  const shell = b.sections.get('composite:blank')
  assert.ok(shell !== undefined)
  assert.ok(shell.text.length < 400, 'blank whiteboard base shell must stay ultra-lean')
  assert.doesNotMatch(shell.text, /You are|rm -rf|Talk like a capable/i)

  const injected = b.sections.get('composite:injected')
  assert.ok(injected !== undefined)
  // Before ticket: falls back cleanly to base_ptc only
  const beforeText = injected.text({ session: { id: 'child-1' } })
  assert.match(beforeText, /## Language and PTC Discipline/)
  assert.doesNotMatch(beforeText, /## Coding and Targeted Edits/)

  // Register Ticket on shared state + deliver [COMPOSITE-TICKET: tk-42] user/message
  const shared = getSharedState(b.dataDir)
  shared.registerTicket({
    ticketId: 'tk-42',
    ownerSessionId: 'lead-1',
    mode: 'rw',
    fragments: ['base_ptc', 'coder', 'cad_strict'],
    rolePrompt: 'Build P05 mounting bracket.',
    capabilities: ['read', 'write', 'verify'],
    writeScopes: ['cad/P05.SLDPRT'],
  })
  b.emitEvent({ id: 'child-1' }, { type: 'user/message', data: { content: '[COMPOSITE-TICKET: tk-42]\nBuild P05' } })

  const afterText = injected.text({ session: { id: 'child-1' } })
  assert.match(afterText, /## Coding and Targeted Edits/)
  assert.match(afterText, /## CAD Verification Discipline/)
  assert.match(afterText, /Build P05 mounting bracket\./)
  assert.match(afterText, /Allowed capabilities: read, write, verify/)

  // when({ agent }) shows verify_deliverable (in capabilities) and hides eng_mark / ctx_index (omitted)
  const agent = { session: { id: 'child-1' } }
  assert.equal(b.registeredTools.get('verify_deliverable').options.when({ agent }), true)
  assert.equal(b.registeredTools.get('eng_mark').options.when({ agent }), false)
  assert.equal(b.registeredTools.get('ctx_index').options.when({ agent }), false)
})

test('readonly whiteboard: ultra-lean read-only shell, read-only run_code guard, and zero write/pwsh tools', () => {
  const ro = boot({ role: 'readonly' })
  const shell = ro.sections.get('composite:readonly')
  assert.ok(shell !== undefined && shell.text.length < 400)
  assert.equal(ro.sections.get('tool:pwsh-runtime')?.text, '', 'readonly shadows pwsh runtime note')
  assert.equal(ro.sections.get('ui:deliverable-file-references')?.text, '')
  assert.ok(ro.check('run_code', { code: "fs.writeFileSync('a', 'b')" }) !== undefined)
  assert.ok(ro.denied.includes('write'))
  assert.ok(ro.denied.includes('pwsh'))
  assert.ok(ro.denied.includes('eng_mark'))
  assert.ok(!ro.denied.includes('verify_deliverable'))
  assert.equal(ro.registeredTools.has('eng_status'), true)
  assert.equal(ro.registeredTools.has('eng_mark'), false)
})

test('shadows deployment-owned boilerplate sections with empty text', () => {
  const { sections } = boot({ role: 'blank' })
  for (const name of [
    'harness:identity',
    'deployment:persona-prefix',
    'deployment:persona-suffix',
    'harness:source',
    'app:web-surface',
    'ui:deliverable-file-references',
    'team:policy',
  ]) {
    const definition = sections.get(name)
    assert.ok(definition !== undefined, `${name} was not shadowed`)
    assert.equal(definition.text, '', `${name} should render nothing`)
    assert.equal(definition.interpolate, false)
  }
})

test('the lead keeps the deliverable guidance: it is the layer that mounts present', () => {
  const lead = boot({ role: 'lead' })
  assert.equal(lead.sections.get('ui:deliverable-file-references'), undefined)
  assert.ok(!lead.denied.includes('present'))
})

test('denies inherited host tools each preset does not mount, never denying own tools', () => {
  const blank = boot({ role: 'blank' })
  for (const name of ['working_directory', 'plugin_manager', 'workflow', 'subagent_fork', 'present', 'skill', 'deputy_memory']) {
    assert.ok(blank.denied.includes(name), `blank should deny ${name}`)
  }
  for (const name of ['read', 'write', 'edit', 'apply_patch', 'pwsh', 'subagent', 'ctx_pack', 'dispatch_plan', 'eng_mark']) {
    assert.ok(!blank.denied.includes(name), `blank mounts ${name} and must not deny it`)
  }
})

test('unknown names are dropped once, not replayed on every turn', () => {
  const { denied, calls, turn } = boot({ role: 'blank', unknown: ['plugin_manager'] })
  assert.ok(denied.includes('working_directory'))
  assert.ok(!denied.includes('plugin_manager'))
  const afterBoot = calls.length
  turn()
  turn()
  assert.equal(calls.length, afterBoot)
})

test('the lead guard rejects mutating code, allows briefs naming destructive calls, and lets reads through', () => {
  const { check } = boot({ role: 'lead' })
  for (const code of [
    "fs.writeFileSync(p, 'x')",
    "fs.openSync(p, 'w')",
    "cp.execSync('dir')",
    'eval(\'fs.writeFileSync(p, "x")\')',
    'const re = /"/\nfs.writeFileSync(p, "x")',
  ]) {
    const denial = check('run_code', { code })
    assert.ok(denial !== undefined && /delegation/.test(denial), `must reject: ${code}`)
  }

  for (const code of [
    "const brief = 'use fs.rmSync(dir) in child'\nawait tools.subagent({ prompt: brief })",
    'fs.openSync("abc.txt", "r")',
    'const re = /"title":\\s*"(.*)"/.exec(line)',
    'const fs = await import("node:fs"); console.log(fs.readFileSync(p, "utf8").length)',
  ]) {
    assert.equal(check('run_code', { code }), undefined, `must allow: ${code}`)
  }
})

test('the lead guard requires a [COMPOSITE-TICKET] when calling subagent for whiteboards, while allowing domain presets', () => {
  const { check } = boot({ role: 'lead' })
  assert.match(
    check('subagent', { agent_preset: 'composite-blank', prompt: 'raw prompt without ticket' }),
    /call dispatch_plan first/,
  )
  assert.match(
    check('subagent', { prompt: 'omitted preset defaults to composite-blank without ticket' }),
    /call dispatch_plan first/,
  )
  assert.equal(
    check('subagent', { agent_preset: 'composite-blank', prompt: '[COMPOSITE-TICKET: tk-1]\nDo work' }),
    undefined,
  )
  assert.equal(
    check('subagent', { agent_preset: 'freecad-draft', prompt: 'Rebuild Box2 draft' }),
    undefined,
  )
})

test('the blank whiteboard guard enforces Neon delegation rule while leaving general run_code unrestricted', () => {
  const blank = boot({ role: 'blank' })
  assert.equal(blank.check('run_code', { code: "require('node:fs').writeFileSync(p, 'x')" }), undefined)
  assert.match(blank.check('subagent', { model: 'gemini-4-neon', prompt: 'x' }), /delegation policy/)
})

test('the preset catalog lists only the ids the subagent tool actually accepts', async () => {
  const presets = [
    { id: 'composite-blank', name: '复合子个体·白板', description: '可写白板' },
    { id: 'composite-ro', name: '复合子个体·只读白板', description: '只读白板' },
    { id: 'not-offered', name: '别的', description: '不该出现' },
  ]
  const { sections } = boot({
    role: 'lead',
    subagent: { ids: ['composite-blank', 'composite-ro'], defaultId: 'composite-blank' },
    presets,
  })
  const catalog = sections.get('composite:presets')
  await flush()
  const text = catalog.text({ scope: 'agent', toolSet: 'step' })
  assert.match(text, /`composite-blank` \(default\)/)
  assert.match(text, /`composite-ro`/)
  assert.doesNotMatch(text, /not-offered/)
})

test('a role the config does not name falls back to blank whiteboard', () => {
  const { sections } = boot({ role: 'anything-else' })
  assert.ok(sections.get('composite:blank') !== undefined)
  assert.equal(sections.get('composite:lead'), undefined)
})

test('cordis.patch.yml collapses static roles into exactly 3 presets and removes ptc escape hatch', () => {
  const patch = fs.readFileSync(path.join(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8')
  assert.doesNotMatch(patch, /tool-subagent-fork/)
  assert.doesNotMatch(patch, /tool-todo|todo_write/)
  assert.doesNotMatch(patch, /^\s*-\s*ptc\s*$/m, 'raw ptc must not be offered in allowedAgentPresets')
  assert.doesNotMatch(patch, /composite-worker|composite-stitch|composite-inspector|composite-integrator/)
  assert.match(patch, /id:\s*composite\b/)
  assert.match(patch, /id:\s*composite-blank\b/)
  assert.match(patch, /id:\s*composite-ro\b/)
  const msMatches = patch.match(/modelSelection:\s*true/g) ?? []
  assert.equal(msMatches.length, 2, 'composite and composite-blank enable modelSelection')
  assert.doesNotMatch(patch, /^\s+maxDepth:/m)
})
