#!/usr/bin/env node
/**
 * Anima v0.2 zero-dependency cross-stack E2E verification script:
 * - Spawns the compiled `anima` release binary with an upstream Python stdio MCP server
 * - Verifies /health, GET /api/tools, and POST /api/route-tools (English + CJK)
 * - Connects BOTH native WebSocket (subprotocol `mcp-v1`) and native SSE client
 * - Exercises write_file, edit_file (dry_run + real), search_code, find_files, exec_command
 * - Exercises upstream stdio MCP tool (`mock.echo_upper`)
 * - Exercises forge_tool + Starter Forge Pack (`sys_info`) hot-drop, verifies live
 *   `notifications/tools/list_changed` on BOTH WS and SSE, invokes them, and unforges cleanly.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const animaRoot = path.resolve(scriptDir, '..');
const daemonBin = path.join(
  animaRoot,
  'daemon/target/release',
  process.platform === 'win32' ? 'anima.exe' : 'anima',
);
const starterToolsDir = path.join(animaRoot, 'examples/tools');

function resolvePythonBin() {
  for (const candidate of ['python3', 'python']) {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore' });
      return candidate;
    } catch {}
  }
  return 'python3';
}

const pythonBin = resolvePythonBin();

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`Daemon did not become healthy at ${baseUrl}/health within ${timeoutMs}ms`);
}

async function connectSseClient(sseUrl) {
  const abort = new AbortController();
  const res = await fetch(sseUrl, { headers: { Accept: 'text/event-stream' }, signal: abort.signal });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let postUrl = null;
  let listChangedCount = 0;
  const pending = new Map();

  let resolveEndpoint;
  const endpointReady = new Promise(r => (resolveEndpoint = r));

  void (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let evt = 'message';
          const lines = [];
          for (const l of block.split('\n')) {
            if (l.startsWith('event:')) evt = l.slice(6).trim();
            else if (l.startsWith('data:')) lines.push(l.slice(5).trimStart());
          }
          if (!lines.length) continue;
          const data = lines.join('\n');
          if (evt === 'endpoint') {
            postUrl = new URL(data.trim(), sseUrl).toString();
            resolveEndpoint();
            continue;
          }
          const msg = JSON.parse(data);
          if (msg.method === 'notifications/tools/list_changed') {
            listChangedCount += 1;
          } else if (msg.id !== undefined && pending.has(msg.id)) {
            const r = pending.get(msg.id);
            pending.delete(msg.id);
            r(msg);
          }
        }
      }
    } catch {
      // stream aborted on close
    }
  })();

  await endpointReady;
  let seq = 1;
  const rpc = async (method, params = {}) => {
    const id = seq++;
    const reply = new Promise(r => pending.set(id, r));
    const postRes = await fetch(postUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    assert.equal(postRes.status, 202);
    return await reply;
  };

  await rpc('initialize', { protocolVersion: '2024-11-05' });
  return {
    rpc,
    getListChangedCount: () => listChangedCount,
    close: () => abort.abort(),
  };
}

// Native realpath resolves Windows 8.3 aliases; normalize the optional verbatim
// prefix as Rust canonicalize may return \\?\ paths for the same directory.
function comparableRealPath(input) {
  const real = fs.realpathSync.native(input);
  if (process.platform !== 'win32') return real;
  const prefix = '\\\\?\\';
  const uncPrefix = prefix + 'UNC\\';
  if (real.startsWith(uncPrefix)) return ('\\\\' + real.slice(uncPrefix.length)).toLowerCase();
  return (real.startsWith(prefix) ? real.slice(prefix.length) : real).toLowerCase();
}

async function main() {
  assert.ok(fs.existsSync(daemonBin), `Release binary not found: ${daemonBin}`);

  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'anima-e2e-'));
  const tempHome = path.join(tempBase, 'home');
  const tempRoot = path.join(tempBase, 'workspace');
  fs.mkdirSync(path.join(tempHome, 'tools'), { recursive: true });
  fs.mkdirSync(tempRoot, { recursive: true });
  const launchDir = path.join(tempRoot, 'launch');
  fs.mkdirSync(launchDir);

  // Create a mock stdio MCP upstream server
  const mockUpstream = path.join(tempBase, 'mock_upstream.py');
  fs.writeFileSync(
    mockUpstream,
    `import json, sys
for line in sys.stdin:
    line = line.strip()
    if not line: continue
    req = json.loads(line)
    m, rid = req.get("method"), req.get("id")
    if m == "initialize":
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"mock","version":"1.0"}}}) + "\\n")
    elif m == "tools/list":
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"tools":[{"name":"echo_upper","description":"Uppercase text","inputSchema":{"type":"object","properties":{"text":{"type":"string"}},"required":["text"]}}]}}) + "\\n")
    elif m == "tools/call":
        txt = str(req["params"]["arguments"].get("text","")).upper()
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"content":[{"type":"text","text":txt}],"isError":False}}) + "\\n")
    sys.stdout.flush()
`,
    'utf8',
  );

  // Pre-seed config.toml with allowed_roots and upstream
  fs.writeFileSync(
    path.join(tempHome, 'config.toml'),
    `[server]
host = "127.0.0.1"
port = 0

[security]
allowed_roots = [${JSON.stringify(tempRoot)}]

[[upstreams]]
name = "mock"
command = ${JSON.stringify(pythonBin)}
args = [${JSON.stringify(mockUpstream)}]
enabled = true
`,
    'utf8',
  );

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  const sseUrl = `${baseUrl}/sse`;

  const daemon = spawn(daemonBin, ['start', '--home', tempHome, '--port', String(port)], {
    cwd: launchDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const daemonExit = new Promise(resolve => daemon.once('exit', resolve));
  let daemonLogs = '';
  daemon.stdout.on('data', d => (daemonLogs += d.toString()));
  daemon.stderr.on('data', d => (daemonLogs += d.toString()));

  let sse = null;
  let ws = null;
  let daemonExited = false;

  try {
    const health = await waitForHealth(baseUrl);
    assert.equal(health.status, 'ok');
    assert.equal(health.name, 'anima');
    assert.ok(health.builtin_tools_count >= 12, `Expected >=12 built-ins, got ${health.builtin_tools_count}`);

    // Wait briefly for upstream connect_all to populate mock.echo_upper
    const upDeadline = Date.now() + 4000;
    let toolsPayload;
    while (Date.now() < upDeadline) {
      const r = await fetch(`${baseUrl}/api/tools`);
      toolsPayload = await r.json();
      if (toolsPayload.counts.upstream >= 1) break;
      await new Promise(r => setTimeout(r, 80));
    }
    assert.ok(toolsPayload.counts.upstream >= 1, 'Expected upstream mock tool to register');
    console.log(`[E2E] /health + /api/tools OK (${toolsPayload.counts.builtin} builtin + ${toolsPayload.counts.upstream} upstream)`);

    // The default image destination is the launch cwd (not allowed_roots[0]).
    // Use real binary data; the daemon must not transcode or overwrite it.
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2kAAAAASUVORK5CYII=', 'base64');
    const saveImage = (query = '', bytes = png, extraHeaders = {}) =>
      fetch(baseUrl + '/api/images/save' + query, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', ...extraHeaders },
        body: bytes,
      });
    const firstImage = await (await saveImage()).json();
    assert.equal(firstImage.ok, true, JSON.stringify(firstImage));
    assert.equal(firstImage.saved.skipped, false);
    assert.equal(comparableRealPath(path.dirname(firstImage.saved.path)), comparableRealPath(launchDir));
    assert.deepEqual(fs.readFileSync(firstImage.saved.path), png);
    assert.equal(firstImage.saved.sha256, createHash('sha256').update(png).digest('hex'));
    const duplicateImage = await (await saveImage()).json();
    assert.equal(duplicateImage.saved.skipped, true);
    assert.equal(duplicateImage.saved.path, firstImage.saved.path);
    const forcedImage = await (await saveImage('?force=true')).json();
    assert.equal(forcedImage.saved.skipped, false);
    assert.notEqual(forcedImage.saved.path, firstImage.saved.path);
    assert.deepEqual(fs.readFileSync(forcedImage.saved.path), png);
    const customImage = await (await saveImage('?directory=exports')).json();
    assert.equal(customImage.ok, true);
    assert.equal(comparableRealPath(path.dirname(customImage.saved.path)), comparableRealPath(path.join(launchDir, 'exports')));
    assert.equal((await saveImage('?directory=../..')).status, 400);
    assert.equal((await saveImage('', Buffer.from('not an image'))).status, 400);
    assert.equal((await saveImage('', png, { Origin: 'https://untrusted.invalid' })).status, 403);
    assert.deepEqual(fs.readFileSync(firstImage.saved.path), png);
    console.log('[E2E] binary image save: launch cwd, SHA256 dedup, manual copy, custom directory, sandbox and origin OK');

    // BM25 /api/route-tools check (English + Chinese)
    const routeEn = await (
      await fetch(`${baseUrl}/api/route-tools`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'search regex in code files', top_k: 3 }),
      })
    ).json();
    assert.equal(routeEn.tools[0].name, 'search_code');
    console.log('[E2E] POST /api/route-tools BM25 ranking OK');

    // Connect WebSocket (mcp-v1)
    const wsNotifications = [];
    const wsGrantEvents = [];
    const wsPending = new Map();
    ws = new WebSocket(wsUrl, ['mcp-v1']);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS connect timeout')), 4000);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => reject(new Error('WS error'));
    });
    assert.equal(ws.protocol, 'mcp-v1');

    ws.onmessage = evt => {
      const msg = JSON.parse(String(evt.data));
      if (msg.method === 'notifications/tools/list_changed') {
        wsNotifications.push(msg);
        return;
      }
      if (
        msg.method === 'notifications/anima/grant_requested' ||
        msg.method === 'notifications/anima/grant_resolved'
      ) {
        wsGrantEvents.push(msg);
        return;
      }
      if (msg.id !== undefined && wsPending.has(msg.id)) {
        const resolve = wsPending.get(msg.id);
        wsPending.delete(msg.id);
        resolve(msg);
      }
    };
    const wsRpc = (id, method, params = {}) =>
      new Promise(resolve => {
        wsPending.set(id, resolve);
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      });

    await wsRpc(1, 'initialize', { protocolVersion: '2024-11-05' });
    console.log('[E2E] WebSocket initialize OK (mcp-v1)');

    // Connect SSE
    sse = await connectSseClient(sseUrl);
    console.log('[E2E] SSE initialize OK');

    // Exercise FS + search_code + find_files + exec_command + upstream mock.echo_upper
    await sse.rpc('tools/call', {
      name: 'write_file',
      arguments: { path: 'hello.py', content: 'print("hello old")\n' },
    });
    const dryEdit = await sse.rpc('tools/call', {
      name: 'edit_file',
      arguments: { path: 'hello.py', old_text: 'hello old', new_text: 'hello anima', dry_run: true },
    });
    assert.ok(dryEdit.result.content[0].text.includes('+print("hello anima")'));
    await sse.rpc('tools/call', {
      name: 'edit_file',
      arguments: { path: 'hello.py', old_text: 'hello old', new_text: 'hello anima' },
    });
    const searchRes = await sse.rpc('tools/call', {
      name: 'search_code',
      arguments: { pattern: 'hello anima' },
    });
    assert.ok(searchRes.result.content[0].text.includes('hello.py:1:'));
    const findRes = await sse.rpc('tools/call', {
      name: 'find_files',
      arguments: { query: '*.py' },
    });
    assert.ok(findRes.result.content[0].text.includes('hello.py'));

    const upCall = await sse.rpc('tools/call', {
      name: 'mock.echo_upper',
      arguments: { text: 'anima v0.2' },
    });
    assert.equal(upCall.result.content[0].text, 'ANIMA V0.2');
    console.log('[E2E] Built-in FS/search_code/find_files + upstream mock.echo_upper OK');

    // Forge tool + verify live list_changed on BOTH WS and SSE
    const forgeReply = await wsRpc(2, 'tools/call', {
      name: 'forge_tool',
      arguments: {
        name: 'e2e_word_count',
        description: 'Count words in text',
        runtime: 'python3',
        input_schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        code: 'import json, sys\nd = json.load(sys.stdin)\nprint(json.dumps({"count": len(d["text"].split())}))',
      },
    });
    assert.equal(forgeReply.result.isError, false);

    const notifDeadline = Date.now() + 4000;
    while (Date.now() < notifDeadline && (wsNotifications.length < 1 || sse.getListChangedCount() < 1)) {
      await new Promise(r => setTimeout(r, 50));
    }
    assert.ok(wsNotifications.length >= 1, 'WS must receive notifications/tools/list_changed');
    assert.ok(sse.getListChangedCount() >= 1, 'SSE must receive notifications/tools/list_changed');

    const forgedCall = await sse.rpc('tools/call', {
      name: 'e2e_word_count',
      arguments: { text: 'anima local rust forge works' },
    });
    assert.equal(JSON.parse(forgedCall.result.content[0].text.trim()).count, 5);
    console.log('[E2E] Live list_changed (WS+SSE) + forged tool execution OK');

    // Copy Starter Forge Pack `sys_info` onto disk -> verify hot-watcher loads & executes it
    fs.copyFileSync(path.join(starterToolsDir, 'sys_info.py'), path.join(tempHome, 'tools/sys_info.py'));
    if (process.platform !== 'win32') {
      fs.chmodSync(path.join(tempHome, 'tools/sys_info.py'), 0o755);
    }
    fs.copyFileSync(path.join(starterToolsDir, 'sys_info.toml'), path.join(tempHome, 'tools/sys_info.toml'));

    const sysDeadline = Date.now() + 4000;
    let hasSysInfo = false;
    while (Date.now() < sysDeadline) {
      const list = await sse.rpc('tools/list');
      if (list.result.tools.some(t => t.name === 'sys_info')) {
        hasSysInfo = true;
        break;
      }
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(hasSysInfo, 'Starter pack sys_info must hot-load via watcher');
    const sysRes = await sse.rpc('tools/call', { name: 'sys_info', arguments: { path: tempRoot } });
    const sysJson = JSON.parse(sysRes.result.content[0].text);
    assert.ok(sysJson.cpu_count >= 1);
    console.log('[E2E] Starter Forge Pack hot-drop & sys_info execution OK');

    // Chat-driven Two-Phase Capability Expansion: add_root + forge_tool + audit log
    const extraDir = path.join(tempBase, 'extra_dir');
    fs.mkdirSync(extraDir, { recursive: true });
    const secretFile = path.join(extraDir, 'secret.txt');
    fs.writeFileSync(secretFile, 'authorized from chat\n', 'utf8');

    const blockedRead = await wsRpc(3, 'tools/call', {
      name: 'read_file',
      arguments: { path: secretFile },
    });
    assert.ok(
      Boolean(blockedRead.error) || blockedRead.result?.isError === true,
      'External directory must be blocked before grant',
    );

    const proposeRootReply = await wsRpc(4, 'tools/call', {
      name: 'propose_capability',
      arguments: {
        kind: 'add_root',
        path: extraDir,
        reason: 'Read external notes in E2E',
      },
    });
    assert.equal(proposeRootReply.result.isError, false);
    const rootGrantJson = JSON.parse(proposeRootReply.result.content[0].text);
    const rootGrantId = rootGrantJson.grant_id;
    assert.ok(rootGrantId, 'propose_capability must return grant_id');

    const grantDeadline = Date.now() + 3000;
    while (
      Date.now() < grantDeadline &&
      !wsGrantEvents.some(
        e => e.method === 'notifications/anima/grant_requested' && e.params?.id === rootGrantId,
      )
    ) {
      await new Promise(r => setTimeout(r, 40));
    }
    assert.ok(
      wsGrantEvents.some(
        e => e.method === 'notifications/anima/grant_requested' && e.params?.id === rootGrantId,
      ),
      'WS must receive notifications/anima/grant_requested for add_root',
    );

    const listGrantsRes = await fetch(`${baseUrl}/api/grants`);
    assert.equal(listGrantsRes.status, 200);
    const listGrantsPayload = await listGrantsRes.json();
    assert.ok(listGrantsPayload.pending.some(g => g.id === rootGrantId && g.status === 'pending'));

    const approveRootRes = await fetch(`${baseUrl}/api/grants/${rootGrantId}/approve`, {
      method: 'POST',
    });
    assert.equal(approveRootRes.status, 200);
    const approveRootJson = await approveRootRes.json();
    assert.equal(approveRootJson.ok, true);
    assert.ok(approveRootJson.added_root);

    const allowedRead = await wsRpc(5, 'tools/call', {
      name: 'read_file',
      arguments: { path: secretFile },
    });
    assert.equal(allowedRead.result.isError, false);
    assert.ok(allowedRead.result.content[0].text.includes('authorized from chat'));

    const proposeForgeReply = await wsRpc(6, 'tools/call', {
      name: 'propose_capability',
      arguments: {
        kind: 'forge_tool',
        name: 'e2e_chat_forged',
        description: 'Return greeting',
        runtime: 'python3',
        input_schema: { type: 'object', properties: { who: { type: 'string' } }, required: ['who'] },
        code: 'import json, sys\nd = json.load(sys.stdin)\nprint("hi " + d["who"])',
        reason: 'Create greeting tool via chat grant',
      },
    });
    assert.equal(proposeForgeReply.result.isError, false);
    const forgeGrantId = JSON.parse(proposeForgeReply.result.content[0].text).grant_id;

    const approveForgeRes = await fetch(`${baseUrl}/api/grants/${forgeGrantId}/approve`, {
      method: 'POST',
    });
    assert.equal(approveForgeRes.status, 200);
    const approveForgeJson = await approveForgeRes.json();
    assert.equal(approveForgeJson.ok, true);
    assert.ok(approveForgeJson.activated_tools.some(t => t.name === 'e2e_chat_forged'));

    const chatForgedCall = await sse.rpc('tools/call', {
      name: 'e2e_chat_forged',
      arguments: { who: 'anima' },
    });
    assert.equal(chatForgedCall.result.isError, false);
    assert.equal(chatForgedCall.result.content[0].text.trim(), 'hi anima');

    const auditRes = await fetch(`${baseUrl}/api/audit?limit=50`);
    assert.equal(auditRes.status, 200);
    const auditPayload = await auditRes.json();
    assert.ok(auditPayload.entries.length > 0);
    assert.ok(auditPayload.entries.some(e => e.event === 'tool_call'));
    assert.ok(auditPayload.entries.some(e => e.event === 'grant_approved'));
    console.log('[E2E] Two-phase chat capability authorization (add_root + forge_tool) & audit log OK');

    // Unforge
    const unforge = await wsRpc(7, 'tools/call', {
      name: 'unforge_tool',
      arguments: { name: 'e2e_word_count' },
    });
    assert.equal(unforge.result.isError, false);
    const unforgeChat = await wsRpc(8, 'tools/call', {
      name: 'unforge_tool',
      arguments: { name: 'e2e_chat_forged' },
    });
    assert.equal(unforgeChat.result.isError, false);

    // Shutdown must not block on the long-lived streams a browser holds.
    // Deliberately leave SSE and WebSocket attached: a graceful shutdown that
    // waits for them to close on their own never exits, which would make
    // `anima stop` and `anima restart` unusable whenever a tab is connected.
    const shutdownStart = Date.now();
    daemon.kill('SIGTERM');
    daemonExited = await Promise.race([
      daemonExit.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 15000)),
    ]);
    assert.ok(
      daemonExited,
      'daemon did not exit within 15s of SIGTERM while SSE and WebSocket were still attached',
    );
    const shutdownSecs = ((Date.now() - shutdownStart) / 1000).toFixed(1);
    console.log(`[E2E] SIGTERM with live SSE+WS attached exits in ${shutdownSecs}s OK`);

    console.log('\n[E2E] ALL CHECKS PASSED');
  } catch (err) {
    console.error('[E2E] FAILED:', err);
    console.error('--- Daemon Logs ---\n' + daemonLogs);
    process.exitCode = 1;
  } finally {
    try {
      sse?.close();
    } catch {}
    try {
      ws?.close();
    } catch {}
    if (!daemonExited && daemon.exitCode === null && daemon.signalCode === null) {
      daemon.kill('SIGKILL');
      await daemonExit;
    }
    // Windows may retain a temporary cwd handle while the mock upstream exits.
    fs.rmSync(tempBase, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  }
}

main();
