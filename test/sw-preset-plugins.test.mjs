// C8: the offline SW preset plugin suite (`src/modules/sw/test/plugins.mjs`)
// used to OOM before printing any PASS line because its fake `tools.restrict`
// kept reporting unknown names that had already been filtered out; the shared
// restrictor retried forever. Run the whole script as a subprocess so a
// regression cannot hang the test runner: it either finishes green or hits the
// explicit timeout / heap cap.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(ROOT, 'src', 'modules', 'sw', 'test', 'plugins.mjs')

test('C8: sw/test/plugins.mjs completes offline (no OOM, all checks pass)', () => {
  const child = spawnSync(process.execPath, ['--max-old-space-size=512', SCRIPT], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env },
  })
  const output = [
    `status=${child.status} signal=${child.signal ?? ''}`,
    child.error ? `error=${child.error.message}` : '',
    'stdout:',
    child.stdout ?? '',
    'stderr:',
    child.stderr ?? '',
  ].join('\n')
  if (child.error) throw child.error
  assert.equal(child.status, 0, `plugins.mjs failed\n${output}`)
  assert.match(child.stdout, /\b0 failed\b/, `plugins.mjs did not report a clean run\n${output}`)
  assert.doesNotMatch(`${child.stdout}\n${child.stderr}`, /heap out of memory|allocation failed|C8_LOOP_GUARD/i)
  assert.match(child.stdout, /PASS\s+遇到未知名字会收窄后重试/)
})
