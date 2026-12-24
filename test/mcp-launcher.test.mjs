// F2 regressions: the launcher must await Cordis plugin activation, report the real
// startup error, and only log success after activation has settled.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mountStdioMcp } from '../src/shared/mcp-launcher.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function captureStderr(run) {
  const chunks = [];
  const original = process.stderr.write;
  process.stderr.write = function capture(chunk) {
    chunks.push(String(chunk));
    return true;
  };
  try {
    const result = await run(chunks);
    return { result, text: chunks.join('') };
  } finally {
    process.stderr.write = original;
  }
}

function serverFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-mcp-launcher-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const serverPath = path.join(dir, 'fake-server.mjs');
  fs.writeFileSync(serverPath, '// fake MCP server placeholder; must never be spawned by these tests\n');
  return { dir, serverPath };
}

const baseOptions = (serverPath) => ({
  tag: 'test-mcp',
  serverName: 'test-mcp',
  serverPath,
  toolCallTimeoutMs: 1000,
});

test('F2: mountStdioMcp awaits ctx.plugin and logs success only after activation resolves', async t => {
  const { serverPath } = serverFixture(t);
  let sawThen = false;
  let stderrAtResolve = -1;
  let chunksRef = null;
  let configSeen;
  const ctx = {
    plugin(plugin, config) {
      configSeen = config;
      return {
        then(resolve) {
          sawThen = true;
          return new Promise((done) => {
            setTimeout(() => {
              stderrAtResolve = chunksRef.length;
              resolve({ uid: 1 });
              done();
            }, 20);
          });
        },
      };
    },
  };
  const { result, text } = await captureStderr(async (chunks) => {
    chunksRef = chunks;
    return mountStdioMcp(ctx, baseOptions(serverPath));
  });
  assert.equal(sawThen, true, 'the launcher must await the fiber returned by ctx.plugin');
  assert.equal(stderrAtResolve, 0, 'nothing (especially not a success line) may be logged before the fiber settles');
  assert.equal(result, true);
  assert.equal(configSeen.failOnStartupError, true, 'initial connection readiness must be required for a true result');
  assert.match(text, /\[test-mcp\] MCP 服务端:/);
  assert.match(text, /\[test-mcp\] 解释器:/);
});

test('F2: mountStdioMcp catches activation rejection and reports the real error without a success line', async t => {
  const { serverPath } = serverFixture(t);
  const ctx = {
    plugin() {
      return {
        then(_resolve, reject) {
          return new Promise(() => {
            setTimeout(() => {
              const error = new Error('cannot get property "root" without inject');
              error.cause = new Error('mock startup cause');
              reject(error);
            }, 10);
          });
        },
      };
    },
  };
  const { result, text } = await captureStderr(() => mountStdioMcp(ctx, baseOptions(serverPath)));
  assert.equal(result, false, 'a rejected Cordis activation must not be reported as mounted');
  assert.match(text, /挂载 MCP 客户端失败/);
  assert.match(text, /cannot get property "root" without inject/);
  assert.match(text, /原因: mock startup cause/);
  assert.match(text, /工具本次不可用/);
  assert.doesNotMatch(text, /MCP 服务端:/, 'success must not be logged on failure');
});

test('F2: a synchronously throwing ctx.plugin is also caught and reported', async t => {
  const { serverPath } = serverFixture(t);
  const ctx = { plugin() { throw new Error('invalid plugin'); } };
  const { result, text } = await captureStderr(() => mountStdioMcp(ctx, baseOptions(serverPath)));
  assert.equal(result, false);
  assert.match(text, /invalid plugin/);
  assert.doesNotMatch(text, /MCP 服务端:/);
});

test('F2: package metadata, lock, and installed mcp-client agree on the >=0.3.0-rc.2 + 0.4 contract', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  const lockRoot = lock.packages[''];
  const locked = lock.packages['node_modules/@deepseek-ai/dsh-mcp-client'];
  assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-mcp-client'], '^0.3.0-rc.2 || ^0.4.0-alpha.1');
  assert.equal(lockRoot.peerDependencies['@deepseek-ai/dsh-mcp-client'], pkg.peerDependencies['@deepseek-ai/dsh-mcp-client']);
  assert.equal(lockRoot.engines.dsh, '>=0.3.0-rc.2 <0.4.0-0 || ^0.4.0-alpha.1');
  assert.equal(pkg.engines.dsh, lockRoot.engines.dsh);
  assert.equal(locked.version, '0.3.0-rc.2');
  assert.match(lock.packages['node_modules/@deepseek-ai/cordis'].version, /^4\.2\./);

  const installedPath = path.join(ROOT, 'node_modules/@deepseek-ai/dsh-mcp-client/package.json');
  const installed = JSON.parse(fs.readFileSync(installedPath, 'utf8'));
  assert.equal(installed.version, locked.version, 'node_modules must match package-lock (run npm ci)');
});

// Real stdio session. A second list_changed can invalidate DSH's freshly captured
// catalog even though both query snapshots contain exactly the same tool names.
test('SW catalog sends one list_changed per actual change and none for repeated activation', {timeout:15000}, async t => {
  const {spawn} = await import('node:child_process')
  const {createInterface} = await import('node:readline')
  const child = spawn(process.execPath, [path.join(ROOT, 'src/modules/sw/server/server.mjs')], {
    windowsHide: true, stdio: ['pipe','pipe','pipe'], signal:t.signal,
    env:{...process.env, SW_MCP_BROKER:'0', SW_MCP_BROKER_ENSURE:'0'},
  })
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]()
  let seq = 0, changes = 0, errors = ''
  child.stderr.on('data', data => { errors = (errors + data).slice(-400) })
  const send = body => child.stdin.write(JSON.stringify({jsonrpc:'2.0',...body}) + '\n')
  async function request(method, params) {
    const id = ++seq
    send({id,method,params})
    for (;;) {
      const {value,done} = await lines.next()
      assert.ok(!done, errors)
      const msg = JSON.parse(value)
      if (msg.method === 'notifications/tools/list_changed') changes++
      if (msg.id !== id) continue
      assert.ok(!msg.error && !msg.result.isError, JSON.stringify(msg.error ?? msg.result.content?.[0]))
      return msg.result
    }
  }
  try {
    await request('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'dsh-test',version:'1'}})
    send({method:'notifications/initialized',params:{}})
    await request('tools/list',{})
    const deltas = []
    for (const action of ['activate','activate','deactivate','activate']) {
      const before = changes
      await request('tools/call',{name:'catalog',arguments:{action,capability:'assembly'}})
      const {tools} = await request('tools/list',{})
      assert.equal(tools.some(t => t.name === 'assembly'),action === 'activate')
      deltas.push(changes - before)
    }
    assert.deepEqual(deltas,[1,0,1,1])
  } finally {
    child.stdin.end()
    child.kill()
  }
})
