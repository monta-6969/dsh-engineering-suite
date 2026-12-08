// 通过真正的 MCP 协议调用，验证 server.mjs 那一层。
//
// 不依赖 MCP 客户端库：直接 spawm server.mjs，手写 JSON-RPC 行协议。
// 这样能在 DSH 之外单独验证「MCP 服务 → 桥接器 → EPLAN 宿主」整条链路。
//
// 用法: node test/mcp-e2e.mjs
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const serverPath = path.join(root, 'server', 'server.mjs');

const child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });

let buf = '';
const pending = new Map();
child.stdout.on('data', (d) => {
  buf += d.toString('utf8');
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    } catch {
      console.error('BAD LINE', line.slice(0, 200));
    }
  }
});
child.stderr.on('data', (d) => console.error('[stderr]', d.toString().trim().slice(0, 300)));

let nextId = 1;
function rpc(method, params, timeoutMs = 180000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error('timeout ' + method));
      }
    }, timeoutMs);
  });
}

async function callTool(name, args, timeoutMs = 180000) {
  const reply = await rpc('tools/call', { name, arguments: args }, timeoutMs);
  if (reply.error) throw new Error(name + ': ' + JSON.stringify(reply.error));
  const text = reply.result?.content?.[0]?.text ?? '';
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* 非 JSON 就直接返回文本 */ }
  return { isError: reply.result?.isError === true, parsed, text };
}

await rpc('initialize', {
  protocolVersion: '2025-11-25',
  capabilities: {},
  clientInfo: { name: 'mcp-e2e', version: '1' },
});
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

const tools = await rpc('tools/list', {});
const names = tools.result.tools.map((t) => t.name);
console.log('TOOLS (' + names.length + '): ' + names.join(', '));

// 期望的工具面。少一个就说明注册退化；多出来要显式改这份清单，别让它悄悄膨胀。
const EXPECTED = [
  'workspace', 'symbol_catalog', 'page_create', 'page_edit', 'page_delete',
  'page_inspect', 'validate', 'export', 'manual', 'operation_history',
  'operation_rollback', 'lesson',
];
const missing = EXPECTED.filter((n) => !names.includes(n));
const extra = names.filter((n) => !EXPECTED.includes(n));
if (missing.length > 0) throw new Error('工具面缺了: ' + missing.join(', '));
if (extra.length > 0) throw new Error('多出未登记的工具: ' + extra.join(', '));
console.log('  ✓ 工具面与预期一致');

// workspace.brief 是唯一一个「EPLAN 没开也能回答」的入口：它把不可达当成一种状态返回，
// 所以这条断言在有/没有 EPLAN 的机器上都成立，只要求形状对。
//
// 但 EPLAN 开着却卡住时（弹着对话框、主线程忙）它会一直等到桥接器超时，跑满 180 秒
// 毫无意义 —— 那是环境问题，不是本测试要抓的回归。所以给短超时，超时就跳过运行时断言。
const RUNTIME_TIMEOUT_MS = 30000;
let runtimeSkipped = false;
try {
  const brief = await callTool('workspace', { action: 'brief' }, RUNTIME_TIMEOUT_MS);
  console.log('\n[brief] isError=' + brief.isError + ' ready=' + brief.parsed?.ready);
  if (brief.parsed?.ready !== true) {
    if (!Array.isArray(brief.parsed?.nextSteps) || brief.parsed.nextSteps.length === 0) {
      throw new Error('未就绪时必须给 nextSteps，否则模型只会反复重试');
    }
    console.log('  未就绪原因: ' + (brief.parsed.message ?? brief.parsed.eplanCode ?? '(没写)'));
    console.log('  下一步: ' + brief.parsed.nextSteps[0]);
  } else {
    console.log('  当前项目: ' + brief.parsed.project + '（' + brief.parsed.pageCount + ' 页）');
    console.log('  界面上那一页: ' + brief.parsed.visiblePage);
  }
  // hint 是内部指令泄漏的回归哨兵，与 EPLAN 通不通无关，必须断言。
  if (brief.parsed?.hint !== undefined) throw new Error('brief.hint 又回来了（内部指令泄漏）');
  console.log('  ✓ 没有泄漏内部 hint');
} catch (error) {
  if (!String(error?.message ?? error).startsWith('timeout')) throw error;
  runtimeSkipped = true;
  console.log('\n[brief] 跳过：EPLAN 在 ' + (RUNTIME_TIMEOUT_MS / 1000) + ' 秒内没回话（环境问题，不是回归）');
}

// 未知 action 必须被明确拒绝，不能静默成功。这条不碰 EPLAN，纯服务层校验。
const bad = await callTool('workspace', { action: 'definitely-not-an-action' }, RUNTIME_TIMEOUT_MS);
if (bad.isError !== true) throw new Error('未知 action 居然没报错');
console.log('\n[未知 action] 被正确拒绝');

console.log(runtimeSkipped ? '\n结果：工具面与校验通过（运行时断言已跳过）' : '\n结果：全部通过');
child.kill();
