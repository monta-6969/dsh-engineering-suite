import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'

// Each process loads the same initially empty cache before any of them may
// allocate. They share one design and all have their own work as well.
if (process.argv[2] === '--process') {
  const {clientIdFor} = await import('../server/session-id.mjs')
  process.send('ready')
  process.once('message', ids => {
    process.send(ids.map(id => [id, clientIdFor(id)]))
    process.disconnect()
  })
} else {
  const dir = mkdtempSync(join(tmpdir(), 'sw-mcp-lanes-'))
  const children = []
  const run = async () => {
    const ready = []
    const replies = []
    for (let i=0; i<6; i++) {
      const proc = spawn(process.execPath, [fileURLToPath(import.meta.url), '--process'], {
        env:{...process.env, SW_MCP_DATA:dir, SW_MCP_LANES:'3', SW_MCP_SESSION_ID:''},
        stdio:['ignore','ignore','inherit','ipc'], windowsHide:true,
      })
      children.push(proc)
      const first = Promise.withResolvers(), reply = Promise.withResolvers()
      ready.push(first.promise)
      replies.push(reply.promise)
      proc.on('message', value => value === 'ready' ? first.resolve() : reply.resolve(value))
      proc.on('error', error => { first.reject(error); reply.reject(error) })
      proc.on('exit', code => { if (code) { first.reject(Error('worker '+code)); reply.reject(Error('worker '+code)) } })
    }
    const answers = Promise.all(replies)
    await Promise.all(ready)
    children.forEach((proc, i) => proc.send(['base', ...Array.from({length:4}, (_,j) => 'p-'+i+'-'+j), 'shaft', 'plate']))
    const ids = new Map()
    for (const [id, client] of (await answers).flat()) {
      if (ids.has(id)) assert.equal(ids.get(id), client)
      ids.set(id, client)
    }
    const saved = JSON.parse(readFileSync(join(dir,'lanes.json'),'utf8'))
    assert.equal(ids.size, 27)
    assert.equal(Object.keys(saved).length, ids.size)
    assert.equal(new Set(ids.values()).size, 3)
    for (const [id, client] of ids) assert.equal(client.split('#L').at(-1), String(saved[id]))
    for (let i=0; i<3; i++) assert.equal(Object.values(saved).filter(v => v === i).length, 9)
    console.log('6 concurrent MCP processes, 27 designs, 3 stable lanes, 9 designs per lane')
  }
  let timer
  try {
    await Promise.race([run(), new Promise((_, reject) => {timer=setTimeout(()=>reject(Error('test timeout')), 20000)})])
  } finally {
    clearTimeout(timer)
    for (const proc of children) if (proc.connected) proc.disconnect()
    rmSync(dir, {recursive:true,force:true})
  }
}
