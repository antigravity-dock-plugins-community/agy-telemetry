const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { CdpController, inspectAntigravity } = require('../lib/cdp');
const { createTranscriptReader, isValidCascadeId } = require('../lib/transcript');
const {
  TOKEN_TYPES,
  classifyTokenGroup,
  summarizeTokenGroups,
  estimateChatBreakdown,
  collectSessionModels,
  ingestTrajectoryStepsUsage,
  ingestTrajectoryStepsHistory,
  resolveCostSummaryTokens,
  computeMetricsCore,
  renderPopoverHtmlCore,
  buildCompactItems,
  canTriggerCompact,
} = require('../lib/telemetry-core');
const { buildInjectionScript } = require('../index');

const PLUGIN_DIR = path.resolve(__dirname, '..');
const GENERIC_RUNTIMES = new Set([
  'node',
  'node.exe',
  'python',
  'python.exe',
  'pythonw',
  'powershell',
  'pwsh',
  'cmd',
  'wscript',
]);

function httpGetJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: 1200 }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          elapsedMs: Date.now() - started,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('HTTP timeout')));
  });
}

function runNodeCli(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(PLUGIN_DIR, 'index.js'), ...args], {
      cwd: PLUGIN_DIR,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function createFakeWsFactory({ onSend } = {}) {
  const created = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
      created.push(this);
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.({});
      });
    }
    send(raw) {
      const msg = JSON.parse(raw);
      if (onSend) onSend(this, msg);
    }
    emitMessage(payload) {
      this.onmessage?.({ data: JSON.stringify(payload) });
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.({});
    }
  }
  return { FakeWebSocket, created };
}

test('manifest, package.json, injection script, and processMatch satisfy AGY contract', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8'));
  const agyManifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'agy-plugin.json'), 'utf8'));

  assert.equal(agyManifest.schemaVersion, 1);
  assert.equal(agyManifest.id, 'agy-telemetry');
  assert.equal(pkg.version, '1.5.0');
  assert.equal(agyManifest.version, pkg.version);
  assert.equal(pkg.author, 'HaoAn');
  assert.equal(agyManifest.author, 'HaoAn');
  assert.ok(agyManifest.homepage && agyManifest.homepage.startsWith('https://'));
  assert.equal(GENERIC_RUNTIMES.has(agyManifest.processMatch.toLowerCase()), false);

  const script = buildInjectionScript('test-token');
  assert.doesNotThrow(() => new vm.Script(script, { filename: 'telemetry-inject.js' }));
  assert.ok(script.includes('__agy_telemetry_dispose'));
});

test('steady-state CDP skips external inspect() and caches non-matching pages without WS thrashing', async () => {
  let clock = 1000;
  let inspectCalls = 0;
  let splashConnects = 0;
  let chatConnects = 0;

  const { FakeWebSocket, created } = createFakeWsFactory({
    onSend(ws, msg) {
      if (ws.url.includes('/devtools/browser/')) {
        ws.emitMessage({ id: msg.id, result: {} });
        return;
      }
      if (ws.url.endsWith('/nonchat')) {
        if (msg.id === 1) {
          splashConnects += 1;
          ws.emitMessage({ id: 1, result: { result: { value: false } } });
        }
        return;
      }
      if (ws.url.endsWith('/chat')) {
        if (msg.id === 1) {
          chatConnects += 1;
          ws.emitMessage({ id: 1, result: { result: { value: true } } });
        } else {
          ws.emitMessage({ id: msg.id, result: {} });
        }
      }
    },
  });

  const controller = new CdpController({
    script: 'window.__agy_ok = true;',
    now: () => clock,
    WebSocketImpl: FakeWebSocket,
    inspect: async () => {
      inspectCalls += 1;
      return { running: true, ports: [9444] };
    },
    json: async (port, route) => {
      if (route === '/json/version') {
        return { webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/b1` };
      }
      if (route === '/json/list') {
        return [
          { id: 's1', type: 'page', url: 'data:text/html,splash', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/s1` },
          { id: 'n1', type: 'page', url: 'https://127.0.0.1:8326/other', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/nonchat` },
          { id: 'c1', type: 'page', url: 'https://127.0.0.1:8326/c/abc', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/chat` },
        ];
      }
      return null;
    },
  });

  await controller.poll();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(inspectCalls, 1);
  assert.equal(controller.port, 9444);
  assert.equal(controller.attachedPages, 1);
  assert.equal(splashConnects, 1);
  assert.equal(chatConnects, 1);

  // Force several HTTP checks and polls: inspectCalls stays 1, nonchat is not re-probed, chat stays attached
  for (let i = 0; i < 6; i += 1) {
    clock += 16000;
    await controller.poll();
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(inspectCalls, 1, 'Must not call inspect() during steady state');
  assert.equal(splashConnects, 1, 'Must not repeatedly reconnect to non-matching page');
  assert.equal(chatConnects, 1, 'Must not reconnect to already attached chat page');

  // Target destroyed event removes chat connection cleanly
  const browserWs = created.find((w) => w.url.includes('/devtools/browser/'));
  browserWs.emitMessage({ method: 'Target.targetDestroyed', params: { targetId: 'c1' } });
  assert.equal(controller.attachedPages, 0);

  controller.stop();
});

test('inspect() timeout/null never triggers onHostGone; confirmed exit waits for 30s grace period', async () => {
  let clock = 1000;
  let hostGoneCount = 0;
  let inspectMode = 'alive';
  let cdpUp = true;

  const { FakeWebSocket } = createFakeWsFactory({
    onSend(ws, msg) {
      ws.emitMessage({ id: msg.id, result: {} });
    },
  });

  const controller = new CdpController({
    script: 'window.__agy_ok = true;',
    now: () => clock,
    hostGoneGraceMs: 30000,
    inspectBackoffMs: 1000,
    WebSocketImpl: FakeWebSocket,
    onHostGone: () => { hostGoneCount += 1; },
    inspect: async () => {
      if (inspectMode === 'throw') throw new Error('PowerShell timeout');
      if (inspectMode === 'null') return null;
      if (inspectMode === 'gone') return { running: false, ports: [] };
      return { running: true, ports: [9444] };
    },
    json: async (port, route) => {
      if (!cdpUp) return null;
      if (route === '/json/version') return { webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/b1` };
      if (route === '/json/list') return [];
      return null;
    },
  });

  await controller.poll();
  assert.equal(controller.port, 9444);

  // Drop CDP and simulate PowerShell timeouts for > 45s
  cdpUp = false;
  controller.closeBrowserWs();
  inspectMode = 'null';
  for (let i = 0; i < 4; i += 1) {
    clock += 15000;
    await controller.poll({ forceHttpCheck: true });
  }
  assert.equal(hostGoneCount, 0, 'Null inspect() must not trigger onHostGone');

  inspectMode = 'throw';
  clock += 20000;
  await controller.poll({ forceHttpCheck: true });
  assert.equal(hostGoneCount, 0, 'Throwing inspect() must not trigger onHostGone');

  // Inspect confirms alive briefly, then gone -> must respect 30s grace period
  inspectMode = 'alive';
  clock += 5000;
  await controller.poll();
  inspectMode = 'gone';
  clock += 20000;
  await controller.poll();
  assert.equal(hostGoneCount, 0, 'Must wait 30s grace period before calling onHostGone');

  clock += 15000;
  await controller.poll();
  assert.equal(hostGoneCount, 1, 'Must trigger onHostGone after 30s confirmed absence');

  controller.stop();
});

test('inspectAntigravity returns null gracefully on runner error', async () => {
  const res = await inspectAntigravity(async () => {
    throw new Error('Command timed out');
  });
  assert.equal(res, null);
});

test('daemon lifecycle: start, health (<1.2s), idempotent re-attach, status, and --stop', async () => {
  const testPort = 12498;
  const stateFile = path.join(os.tmpdir(), `agy-telemetry-test-${process.pid}-${Date.now()}.json`);
  const env = {
    AGY_TELEMETRY_PORT: String(testPort),
    AGY_TELEMETRY_STATE_FILE: stateFile,
    AGY_TELEMETRY_CDP_PORT: '65534',
  };

  const daemon = spawn(process.execPath, [path.join(PLUGIN_DIR, 'index.js'), '--daemon'], {
    cwd: PLUGIN_DIR,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let daemonExited = false;
  const daemonExitPromise = new Promise((resolve) => {
    daemon.on('close', (code) => {
      daemonExited = true;
      resolve(code);
    });
  });

  try {
    let health = null;
    for (let i = 0; i < 30; i += 1) {
      try {
        health = await httpGetJson(testPort, '/health');
        if (health.statusCode === 200) break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    assert.ok(health);
    assert.equal(health.statusCode, 200);
    assert.ok(health.elapsedMs < 1200);
    assert.equal(health.body.service, 'agy-telemetry');
    assert.equal(health.body.version, '1.5.0');

    const dup = await runNodeCli(['--daemon'], env);
    assert.equal(dup.code, 0);
    assert.match(dup.stdout, /already running/i);

    const statusRes = await runNodeCli(['--status'], env);
    assert.equal(statusRes.code, 0);
    assert.equal(JSON.parse(statusRes.stdout).version, '1.5.0');

    const stopRes = await runNodeCli(['--stop'], env);
    assert.equal(stopRes.code, 0);

    const exitCode = await Promise.race([
      daemonExitPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Daemon did not exit within 5s')), 5000)),
    ]);
    assert.equal(exitCode, 0);
    assert.equal(fs.existsSync(stateFile), false);
  } finally {
    if (!daemonExited) daemon.kill('SIGKILL');
    try { fs.unlinkSync(stateFile); } catch {}
  }
});

test('--once injects ready CDP target and exits with code 0 without creating server/state', async () => {
  const injectedOps = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/browser/b1` }));
      return;
    }
    if (req.url === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'chat-1',
            type: 'page',
            title: 'Chat',
            url: 'https://127.0.0.1:8326/c/test-session',
            webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/page/chat-1`,
          },
        ])
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    let buf = Buffer.alloc(0);
    const sendFrame = (text) => {
      const payload = Buffer.from(text, 'utf8');
      const header = payload.length < 126
        ? Buffer.from([0x81, payload.length])
        : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
      socket.write(Buffer.concat([header, payload]));
    };
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const lenByte = buf[1] & 0x7f;
        let offset = 2;
        let len = lenByte;
        if (lenByte === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (lenByte === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const masked = (buf[1] & 0x80) !== 0;
        const total = offset + (masked ? 4 : 0) + len;
        if (buf.length < total) return;
        const opcode = buf[0] & 0x0f;
        let payload = buf.subarray(offset + (masked ? 4 : 0), total);
        if (masked) {
          const mask = buf.subarray(offset, offset + 4);
          payload = Buffer.from(payload);
          for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
        }
        buf = buf.subarray(total);
        if (opcode === 0x8) {
          socket.end();
          return;
        }
        if (opcode !== 0x1) continue;
        const msg = JSON.parse(payload.toString('utf8'));
        injectedOps.push(msg.method);
        if (msg.id === 1) {
          sendFrame(JSON.stringify({ id: msg.id, result: { result: { value: true } } }));
        } else {
          sendFrame(JSON.stringify({ id: msg.id, result: {} }));
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const cdpPort = server.address().port;
  const stateFile = path.join(os.tmpdir(), `agy-telemetry-once-${process.pid}-${Date.now()}.json`);
  try {
    const res = await runNodeCli(['--once'], {
      AGY_TELEMETRY_CDP_PORT: String(cdpPort),
      AGY_TELEMETRY_STATE_FILE: stateFile,
    });
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /Once mode attached 1 page\(s\)/);
    assert.ok(injectedOps.includes('Page.addScriptToEvaluateOnNewDocument'));
    assert.equal(fs.existsSync(stateFile), false);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('TokenType (0..10) and name fallbacks map cleanly to 5 top-level context categories', () => {
  assert.equal(classifyTokenGroup({ type: TOKEN_TYPES.UNSPECIFIED, name: '' }), 'other');
  assert.equal(classifyTokenGroup({ type: TOKEN_TYPES.SYSTEM_PROMPT, name: 'system' }), 'sys');
  assert.equal(classifyTokenGroup({ type: TOKEN_TYPES.TOOLS, name: 'builtin' }), 'tools');
  assert.equal(classifyTokenGroup({ type: TOKEN_TYPES.RULES, name: 'r' }), 'custom');
  assert.equal(classifyTokenGroup({ type: TOKEN_TYPES.MCP_TOOLS, name: 'mcp_fs' }), 'tools');
  assert.equal(classifyTokenGroup({ type: TOKEN_TYPES.SKILLS, name: 's' }), 'custom');
  assert.equal(classifyTokenGroup({ type: TOKEN_TYPES.SUBAGENTS, name: 'sa' }), 'custom');
  assert.equal(classifyTokenGroup({ type: TOKEN_TYPES.CHAT_MESSAGES, name: 'c' }), 'chat');
  assert.equal(classifyTokenGroup({ type: TOKEN_TYPES.WORKFLOWS, name: 'w' }), 'custom');
  assert.equal(classifyTokenGroup({ type: TOKEN_TYPES.PLUGINS, name: 'p' }), 'custom');
  assert.equal(classifyTokenGroup({ type: TOKEN_TYPES.FLOWS, name: 'f' }), 'custom');
  assert.equal(classifyTokenGroup({ type: 99, name: 'unrecognized_bucket' }), 'other');

  // Name fallbacks when type is 0 or omitted
  assert.equal(classifyTokenGroup({ type: 0, name: 'System Prompt' }), 'sys');
  assert.equal(classifyTokenGroup({ type: 0, name: 'User Rules' }), 'custom');
  assert.equal(classifyTokenGroup({ type: 0, name: 'Agent Skill' }), 'custom');
  assert.equal(classifyTokenGroup({ type: 0, name: 'Subagent Context' }), 'custom');
  assert.equal(classifyTokenGroup({ type: 0, name: 'Workflow Defs' }), 'custom');
  assert.equal(classifyTokenGroup({ type: 0, name: 'Plugin Manifest' }), 'custom');
  assert.equal(classifyTokenGroup({ type: 0, name: 'Flow State' }), 'custom');
  assert.equal(classifyTokenGroup({ type: 0, name: 'MCP Server' }), 'tools');
  assert.equal(classifyTokenGroup({ type: 0, name: 'Built-in Tools' }), 'tools');
  assert.equal(classifyTokenGroup({ type: 0, name: 'Chat History' }), 'chat');
  assert.equal(classifyTokenGroup({ type: 0, name: 'Messages' }), 'chat');

  const summary = summarizeTokenGroups([
    { type: 1, name: 'System', numTokens: 2000 },
    { type: 2, name: 'Tools', numTokens: 3000 },
    { type: 4, name: 'MCP Tools', numTokens: 1500 },
    { type: 3, name: 'Rules', numTokens: 400 },
    { type: 5, name: 'Skills', numTokens: 600 },
    { type: 6, name: 'Subagents', numTokens: 250 },
    { type: 8, name: 'Workflows', numTokens: 350 },
    { type: 9, name: 'Plugins', numTokens: 150 },
    { type: 10, name: 'Flows', numTokens: 250 },
    { type: 7, name: 'Chat', numTokens: 12000 },
    { type: 0, name: 'Reserved', numTokens: 500 },
  ]);

  assert.equal(summary.sysTokens, 2000);
  assert.equal(summary.toolsTokens, 4500);
  assert.equal(summary.customTokens, 2000);
  assert.equal(summary.chatTokens, 12000);
  assert.equal(summary.otherTokens, 500);
  assert.equal(summary.customBreakdown.length, 6);
});

test('TokenGroup children collect sub-items without double counting', () => {
  const summary = summarizeTokenGroups([
    {
      type: TOKEN_TYPES.RULES,
      name: 'Custom',
      numTokens: 1000,
      children: [
        { type: TOKEN_TYPES.RULES, name: 'workspace-rules', numTokens: 400 },
        { type: TOKEN_TYPES.SKILLS, name: 'pdf-skill', numTokens: 600 },
      ],
    },
    {
      type: TOKEN_TYPES.CHAT_MESSAGES,
      name: 'chat',
      numTokens: 5000,
      children: [
        { type: TOKEN_TYPES.CHAT_MESSAGES, name: 'Recent Turns', numTokens: 3200 },
        { type: TOKEN_TYPES.CHAT_MESSAGES, name: 'Compacted Summary', numTokens: 1800 },
      ],
    },
    {
      type: TOKEN_TYPES.UNSPECIFIED,
      name: 'container',
      numTokens: 0,
      children: [
        { type: TOKEN_TYPES.MCP_TOOLS, name: 'github-mcp', numTokens: 700 },
        { type: TOKEN_TYPES.UNSPECIFIED, name: 'misc', numTokens: 300 },
      ],
    },
  ]);

  assert.equal(summary.customTokens, 1000);
  assert.equal(summary.toolsTokens, 700);
  assert.equal(summary.chatTokens, 5000);
  assert.equal(summary.otherTokens, 300);
  assert.deepEqual(summary.customBreakdown, [
    { label: '规则', tokens: 400 },
    { label: '技能', tokens: 600 },
  ]);
  assert.deepEqual(summary.chatChildren, [
    { name: 'Recent Turns', tokens: 3200 },
    { name: 'Compacted Summary', tokens: 1800 },
  ]);
});

test('estimateChatBreakdown proportionally splits chatTokens across user, model, and tool steps', () => {
  const steps = [
    {
      step: {
        case: 'userInput',
        value: {
          userResponse: 'A'.repeat(100),
          items: [{ item: { case: 'image', value: { dataUrl: `data:image/png;base64,${'x'.repeat(5000)}` } } }],
        },
      },
    },
    {
      step: {
        case: 'plannerResponse',
        value: {
          thinking: 'T'.repeat(50000), // excluded from multi-turn context retention
          rawThinking: 'R'.repeat(50000),
          response: 'B'.repeat(1400),
          toolCalls: [{ id: 'tc-1', name: 'run_command', argumentsJson: '{"cmd":"ls"}' }],
        },
      },
      metadata: { modelUsage: { inputTokens: 100, cacheReadTokens: 200, outputTokens: 300 } },
    },
    {
      step: {
        case: 'runCommand',
        value: {
          commandLine: 'ls -la',
          output: 'C'.repeat(2100),
        },
      },
    },
  ];

  const est = estimateChatBreakdown(steps, 10000);
  assert.equal(est.hasEstimate, true);
  assert.equal(est.userTokens + est.modelTokens + est.toolTokens, 10000);
  assert.ok(est.userTokens > 0 && est.userTokens < est.modelTokens);
  assert.ok(est.toolTokens > est.modelTokens);

  // Even-split rounding edge cases preserve exact sum
  const tri = estimateChatBreakdown(
    [
      { step: { case: 'userInput', value: { text: 'aaaa' } } },
      { step: { case: 'plannerResponse', value: { response: 'bbbb' } } },
      { step: { case: 'viewFile', value: { content: 'cccc' } } },
    ],
    100
  );
  assert.equal(tri.userTokens + tri.modelTokens + tri.toolTokens, 100);
  assert.deepEqual([tri.userTokens, tri.modelTokens, tri.toolTokens].sort((a, b) => a - b), [33, 33, 34]);

  // Zero-weight / empty / missing steps edge cases
  const emptyEst = estimateChatBreakdown([], 8000);
  assert.equal(emptyEst.hasEstimate, false);
  assert.equal(emptyEst.userTokens, 0);

  const zeroWeightEst = estimateChatBreakdown(
    [
      { step: { case: 'userInput', value: {} } },
      { step: { case: 'plannerResponse', value: { thinking: 'only thinking' } } },
      { step: { case: 'runCommand', value: { exitCode: 0 } } },
    ],
    8000
  );
  assert.equal(zeroWeightEst.hasEstimate, false);

  const zeroChatEst = estimateChatBreakdown(steps, 0);
  assert.equal(zeroChatEst.hasEstimate, false);
});

test('computeMetricsCore and renderPopoverHtmlCore render 5 categories and estimated chat sub-rows', () => {
  const state = {
    conversationId: 'conv-1',
    trajectorySlice: {
      totalStepsLength: 3,
      stepsInSlice: [
        { step: { case: 'userInput', value: { userResponse: 'u'.repeat(1000) } } },
        {
          step: {
            case: 'plannerResponse',
            value: {
              response: 'm'.repeat(2000),
              thinking: 'x'.repeat(20000),
              toolCalls: [{ id: '1', name: 'viewFile', argumentsJson: '{"path":"a.js"}' }],
            },
          },
          metadata: {
            modelUsage: { inputTokens: 500, cacheReadTokens: 1500, outputTokens: 200 },
          },
        },
        { step: { case: 'viewFile', value: { content: 'f'.repeat(3000) } } },
      ],
      generatorMetadatasInSlice: [{ plannerConfig: { modelName: 'gemini-3-pro' } }],
    },
    contextWindowUsage: {
      estimatedTokensUsed: 100000,
      maxContextTokens: 1000000,
      tokenGroups: [
        { type: 1, name: 'system', numTokens: 5000 },
        { type: 3, name: 'rules', numTokens: 2000 },
        { type: 5, name: 'skills', numTokens: 1000 },
        { type: 2, name: 'tools', numTokens: 10000 },
        { type: 4, name: 'mcp', numTokens: 2000 },
        { type: 7, name: 'chat', numTokens: 78000 },
        { type: 0, name: 'other', numTokens: 2000 },
      ],
    },
  };

  const metrics = computeMetricsCore(state, 'conv-1');
  assert.equal(metrics.sysTokens, 5000);
  assert.equal(metrics.customTokens, 3000);
  assert.equal(metrics.toolsTokens, 12000);
  assert.equal(metrics.chatTokens, 78000);
  assert.equal(metrics.otherTokens, 2000);
  assert.equal(metrics.chatEstimate.hasEstimate, true);
  assert.equal(
    metrics.chatEstimate.userTokens + metrics.chatEstimate.modelTokens + metrics.chatEstimate.toolTokens,
    78000
  );

  const html = renderPopoverHtmlCore('context', metrics);
  assert.match(html, /#94a3b8/);
  assert.match(html, /#10b981/);
  assert.match(html, /#a78bfa/);
  assert.match(html, /#3b82f6/);
  assert.match(html, /#f59e0b/);
  assert.match(html, /系统提示词/);
  assert.match(html, /规则与定制/);
  assert.match(html, /工具定义/);
  assert.match(html, /对话消息/);
  assert.match(html, /其他上下文/);
  assert.match(html, /data-expand-key="custom" data-open="false"/);
  assert.match(html, /data-expand-key="chat" data-open="false"/);
  assert.match(html, /agy-pop-chevron/);
  assert.match(html, /agy-pop-drawer/);
  assert.match(html, /用户输入 \(估算\)/);
  assert.match(html, /模型回复 \(估算\)/);
  assert.match(html, /工具记录 \(估算\)/);
  assert.match(html, /≈~/);
  assert.doesNotMatch(html, /agy-pop-badge/);
  assert.doesNotMatch(html, /data-expand-key="models"/);

  const chatExpandedHtml = renderPopoverHtmlCore('context', metrics, { expandedKey: 'chat' });
  assert.match(chatExpandedHtml, /data-expand-key="chat" data-open="true"/);
  assert.match(chatExpandedHtml, /data-expand-key="custom" data-open="false"/);

  // When customTokens === 0, otherTokens === 0, and steps are missing: omit optional rows & estimates
  const minimal = computeMetricsCore({
    trajectorySlice: { stepsInSlice: [] },
    contextWindowUsage: {
      estimatedTokensUsed: 5000,
      maxContextTokens: 100000,
      tokenGroups: [
        { type: 1, numTokens: 1000 },
        { type: 2, numTokens: 1000 },
        { type: 7, numTokens: 3000 },
      ],
    },
  }, 'conv-2');
  const minHtml = renderPopoverHtmlCore('context', minimal);
  assert.match(minHtml, /系统提示词/);
  assert.match(minHtml, /工具定义/);
  assert.match(minHtml, /对话消息/);
  assert.doesNotMatch(minHtml, /规则与定制/);
  assert.doesNotMatch(minHtml, /其他上下文/);
  assert.doesNotMatch(minHtml, /用户输入 \(估算\)/);
  assert.doesNotMatch(minHtml, /#10b981/);
  assert.doesNotMatch(minHtml, /#f59e0b/);
});

test('multi-model session tracks all called models with +N badge and hover-expanded details', () => {
  const multiState = {
    conversationId: 'conv-multi',
    trajectorySlice: {
      stepsInSlice: [],
      generatorMetadatasInSlice: [
        { plannerConfig: { modelName: 'gemini-3-pro' } },
        { plannerConfig: { modelName: 'gemini-4-hydrogen-high' } },
        { plannerConfig: { modelName: 'gemini-3-pro' } }, // switched back to gemini-3-pro
        { plannerConfig: { modelName: '   ' } },
      ],
    },
    contextWindowUsage: {
      estimatedTokensUsed: 50000,
      maxContextTokens: 256000,
      tokenGroups: [
        { type: 1, numTokens: 10000 },
        { type: 2, numTokens: 5000 },
        { type: 7, numTokens: 35000 },
      ],
    },
  };

  const metrics = computeMetricsCore(multiState, 'conv-multi');
  assert.equal(metrics.modelName, 'gemini-3-pro');
  assert.deepEqual(metrics.modelNames, ['gemini-3-pro', 'gemini-4-hydrogen-high']);

  const collapsedHtml = renderPopoverHtmlCore('context', metrics);
  assert.match(collapsedHtml, /data-expand-key="models" data-open="false"/);
  assert.match(collapsedHtml, /<span class="agy-pop-badge">\+1<\/span>/);
  assert.match(collapsedHtml, /正在使用/);
  assert.match(collapsedHtml, /曾调用/);

  const expandedHtml = renderPopoverHtmlCore('context', metrics, { expandedKey: 'models' });
  assert.match(expandedHtml, /data-expand-key="models" data-open="true"/);
  const currentMatch = expandedHtml.match(/正在使用[\s\S]*?<span class="agy-pop-model agy-pop-model-full"[^>]*>([^<]+)<\/span>/);
  assert.equal(currentMatch?.[1], 'gemini-3-pro');
  const historyMatch = expandedHtml.match(/class="agy-pop-model-list">([\s\S]*?)<\/div>/);
  assert.ok(historyMatch);
  assert.match(historyMatch[1], /gemini-4-hydrogen-high/);
  assert.doesNotMatch(historyMatch[1], /gemini-3-pro/);

  // 3 distinct models -> +2 badge and both historical models shown
  const triMetrics = computeMetricsCore({
    trajectorySlice: {
      stepsInSlice: [],
      generatorMetadatasInSlice: [
        { plannerConfig: { modelName: 'claude-sonnet-5-5-high' } },
        { plannerConfig: { modelName: 'gemini-3-pro' } },
        { plannerConfig: { modelName: 'gemini-4-hydrogen-high' } },
      ],
    },
    contextWindowUsage: { estimatedTokensUsed: 1000, maxContextTokens: 512000, tokenGroups: [] },
  }, 'conv-tri');
  assert.equal(triMetrics.modelName, 'gemini-4-hydrogen-high');
  assert.deepEqual(triMetrics.modelNames, ['claude-sonnet-5-5-high', 'gemini-3-pro', 'gemini-4-hydrogen-high']);
  const triHtml = renderPopoverHtmlCore('context', triMetrics, { expandedKey: 'models' });
  assert.match(triHtml, /<span class="agy-pop-badge">\+2<\/span>/);
  assert.match(triHtml, /512K/);

  // Multiple pinned drawers stay open simultaneously without cancelling each other
  const multiPinnedMetrics = computeMetricsCore({
    trajectorySlice: {
      stepsInSlice: [
        { step: { case: 'userInput', value: { text: 'hello world' } } },
        { step: { case: 'plannerResponse', value: { response: 'hi there' } } },
      ],
      generatorMetadatasInSlice: [
        { plannerConfig: { modelName: 'gemini-3-pro' } },
        { plannerConfig: { modelName: 'gemini-4-hydrogen-high' } },
      ],
    },
    contextWindowUsage: {
      estimatedTokensUsed: 50000,
      maxContextTokens: 512000,
      tokenGroups: [
        { type: 1, numTokens: 5000 },
        { type: 2, numTokens: 5000 },
        { type: 7, numTokens: 40000 },
      ],
    },
  }, 'conv-pinned');
  const pinnedHtml = renderPopoverHtmlCore('context', multiPinnedMetrics, {
    expandedKey: null,
    pinnedKeys: new Set(['chat', 'models']),
  });
  assert.match(pinnedHtml, /data-expand-key="chat" data-open="true" data-pinned="true"/);
  assert.match(pinnedHtml, /data-expand-key="models" data-open="true" data-pinned="true"/);
});

test('collectSessionModels detects historical models when generatorMetadatasInSlice is sliced to latest 1', () => {
  const clientModelConfigs = [
    {
      label: 'Gemini 3.1 Pro (High)',
      modelId: 'gemini-3.1-pro-high',
      modelOrAlias: { choice: { case: 'model', value: 1408 } },
    },
    {
      label: 'Gemini 4 Hydrogen (High)',
      modelId: '',
      modelOrAlias: { choice: { case: 'model', value: 1525 } },
    },
    {
      label: 'Orchestrator (Neon)',
      modelId: 'orchestrator-neon',
      modelOrAlias: { choice: { case: 'alias', value: 7 } },
    },
  ];
  const learnedModelNames = new Map();
  const sessionModelHistory = new Map();

  // Real Antigravity slice: generatorMetadatasInSlice only has 1 entry (latest),
  // while stepsInSlice retains generatorModel enums from earlier turns.
  const slicedState = {
    conversationId: 'conv-sliced',
    trajectorySlice: {
      stepsInSlice: [
        { step: { case: 'userInput', value: { text: 'first prompt' } } },
        { step: { case: 'plannerResponse', value: { response: 'hi' } }, metadata: { generatorModel: 1408 } },
        { step: { case: 'userInput', value: { text: 'second prompt' } } },
        { step: { case: 'plannerResponse', value: { response: 'hey' } }, metadata: { generatorModel: 1525 } },
      ],
      generatorMetadatasInSlice: [
        { plannerConfig: { modelName: 'gemini-4-hydrogen-high' } },
      ],
    },
    contextWindowUsage: { estimatedTokensUsed: 50000, maxContextTokens: 512000, tokenGroups: [] },
  };

  const metrics = computeMetricsCore(slicedState, 'conv-sliced', {
    clientModelConfigs,
    learnedModelNames,
    sessionModelHistory,
  });
  assert.equal(metrics.modelName, 'gemini-4-hydrogen-high');
  assert.deepEqual(metrics.modelNames, ['gemini-3.1-pro-high', 'gemini-4-hydrogen-high']);
  assert.equal(learnedModelNames.get('model:1525'), 'gemini-4-hydrogen-high');

  const html = renderPopoverHtmlCore('context', metrics, { expandedKey: 'models' });
  assert.match(html, /<span class="agy-pop-badge">\+1<\/span>/);
  assert.match(html, /正在使用[\s\S]*gemini-4-hydrogen-high/);
  assert.match(html, /曾调用[\s\S]*gemini-3\.1-pro-high/);

  // Same-model slug deduplication: label 'Gemini 4 Hydrogen (High)' vs 'gemini-4-hydrogen-high' must NOT duplicate
  const singleModelState = {
    conversationId: 'conv-single-dedup',
    trajectorySlice: {
      stepsInSlice: [
        { step: { case: 'plannerResponse', value: { response: 'ok' } }, metadata: { generatorModel: 1525 } },
      ],
      generatorMetadatasInSlice: [
        { plannerConfig: { modelName: 'gemini-4-hydrogen-high' } },
      ],
    },
    contextWindowUsage: { estimatedTokensUsed: 1000, maxContextTokens: 512000, tokenGroups: [] },
  };
  const deduped = collectSessionModels(singleModelState, 'conv-single-dedup', {
    clientModelConfigs,
    learnedModelNames: new Map(),
    sessionModelHistory: new Map(),
  });
  assert.equal(deduped.modelName, 'gemini-4-hydrogen-high');
  assert.deepEqual(deduped.modelNames, ['gemini-4-hydrogen-high']);
  const singleHtml = renderPopoverHtmlCore('context', {
    ...metrics,
    modelName: deduped.modelName,
    modelNames: deduped.modelNames,
  });
  assert.doesNotMatch(singleHtml, /agy-pop-badge/);

  // costSummary.turnCosts + unknown internal enum falling back to requestedModel
  const costAndAliasState = {
    conversationId: 'conv-cost-alias',
    costSummary: {
      turnCosts: {
        'exec-1': { turn: { pricing: { modelName: 'claude-sonnet-5-5-high' } } },
      },
    },
    trajectorySlice: {
      stepsInSlice: [
        {
          step: { case: 'plannerResponse', value: { response: 'routed' } },
          metadata: {
            generatorModel: 9999,
            requestedModel: { choice: { case: 'alias', value: 7 } },
          },
        },
      ],
      generatorMetadatasInSlice: [],
    },
  };
  const aliasRes = collectSessionModels(costAndAliasState, 'conv-cost-alias', {
    clientModelConfigs,
    learnedModelNames: new Map(),
    sessionModelHistory: new Map(),
  });
  assert.equal(aliasRes.modelName, 'orchestrator-neon');
  assert.deepEqual(aliasRes.modelNames, ['claude-sonnet-5-5-high', 'orchestrator-neon']);

  // sessionModelHistory retains older model after stepsInSlice scrolls past 50 steps
  const scrolledState = {
    conversationId: 'conv-sliced',
    trajectorySlice: {
      stepsInSlice: [
        { step: { case: 'plannerResponse', value: { response: 'later' } }, metadata: { generatorModel: 1525 } },
      ],
      generatorMetadatasInSlice: [
        { plannerConfig: { modelName: 'gemini-4-hydrogen-high' } },
      ],
    },
  };
  const retained = collectSessionModels(scrolledState, 'conv-sliced', {
    clientModelConfigs,
    learnedModelNames,
    sessionModelHistory,
  });
  assert.equal(retained.modelName, 'gemini-4-hydrogen-high');
  assert.deepEqual(retained.modelNames, ['gemini-3.1-pro-high', 'gemini-4-hydrogen-high']);
});

test('computeMetricsCore uses costSummary.total.cumulativeTotal (including BigInt) and sessionUsageHistory beyond 50-step slice', () => {
  // 1. Long conversation sliced to last 50 steps, but costSummary.total.cumulativeTotal has full BigInt totals
  const fullCostState = {
    conversationId: 'conv-full-cost',
    costSummary: {
      total: {
        cumulativeTotal: {
          input: { tokens: 3043234n },
          cacheRead: { tokens: 78255109n },
          output: { tokens: 201204n },
          thinking: { tokens: 80000n },
          response: { tokens: 121204n },
        },
      },
    },
    trajectorySlice: {
      totalStepsLength: 420,
      stepsSlice: { startIndex: 370, endIndexExclusive: 420 },
      stepsInSlice: [
        {
          step: { case: 'plannerResponse', value: { response: 'recent' } },
          metadata: {
            modelUsage: {
              inputTokens: 557755,
              cacheReadTokens: 16390466,
              outputTokens: 14962,
              thinkingOutputTokens: 5175,
              responseOutputTokens: 9787,
            },
          },
        },
      ],
    },
  };

  const costMetrics = computeMetricsCore(fullCostState, 'conv-full-cost');
  assert.equal(costMetrics.totalUncachedInput, 3043234);
  assert.equal(costMetrics.totalCacheRead, 78255109);
  assert.equal(costMetrics.totalOutput, 201204);
  assert.equal(costMetrics.totalThinkingOut, 80000);
  assert.equal(costMetrics.totalResponseOut, 121204);
  assert.equal(costMetrics.totalTokens, 3043234 + 78255109 + 201204);
  assert.equal(costMetrics.cacheHitPct, 96);

  // 2. Fallback to turnCosts when total.cumulativeTotal is absent
  const turnCostResolved = resolveCostSummaryTokens({
    turnCosts: {
      t1: {
        turn: {
          input: { tokens: 1000n },
          cacheRead: { tokens: 9000n },
          output: { tokens: 500n },
          thinking: { tokens: 200n },
          response: { tokens: 300n },
        },
      },
      t2: {
        turn: {
          input: { tokens: 2000n },
          cacheRead: { tokens: 18000n },
          output: { tokens: 1000n },
          thinking: { tokens: 400n },
          response: { tokens: 600n },
        },
      },
    },
  });
  assert.deepEqual(turnCostResolved, {
    uncachedInput: 3000,
    cacheRead: 27000,
    output: 1500,
    thinkingOut: 600,
    responseOut: 900,
    total: 31500,
  });

  // 3. Without costSummary, sessionUsageHistory retains earlier step usage after stepsInSlice scrolls forward
  const sessionUsageHistory = new Map();
  const earlySlice = {
    trajectorySlice: {
      totalStepsLength: 2,
      stepsSlice: { startIndex: 0, endIndexExclusive: 2 },
      stepsInSlice: [
        {
          step: { case: 'plannerResponse', value: { response: 'p1' } },
          metadata: {
            modelApiContentId: 'mc-1',
            modelUsage: { inputTokens: 1000, cacheReadTokens: 4000, outputTokens: 200, thinkingOutputTokens: 50, responseOutputTokens: 150 },
          },
        },
      ],
    },
  };
  computeMetricsCore(earlySlice, 'conv-scroll', { sessionUsageHistory });

  const laterSlice = {
    trajectorySlice: {
      totalStepsLength: 60,
      stepsSlice: { startIndex: 58, endIndexExclusive: 60 },
      stepsInSlice: [
        {
          step: { case: 'plannerResponse', value: { response: 'p2' } },
          metadata: {
            modelApiContentId: 'mc-2',
            modelUsage: { inputTokens: 2000, cacheReadTokens: 8000, outputTokens: 300, thinkingOutputTokens: 100, responseOutputTokens: 200 },
          },
        },
      ],
    },
  };
  const scrolledMetrics = computeMetricsCore(laterSlice, 'conv-scroll', { sessionUsageHistory });
  assert.equal(scrolledMetrics.totalUncachedInput, 3000);
  assert.equal(scrolledMetrics.totalCacheRead, 12000);
  assert.equal(scrolledMetrics.totalOutput, 500);
  assert.equal(scrolledMetrics.totalTokens, 15500);

  // 4. Full-history backfill via ingestTrajectoryStepsUsage merges with live stepsInSlice without double counting
  const backfillHistory = new Map();
  const fullSteps = [
    {
      step: { case: 'plannerResponse', value: { response: 'old1' } },
      metadata: {
        modelApiContentId: 'old-1',
        modelUsage: { inputTokens: 10000, cacheReadTokens: 90000, outputTokens: 1000, thinkingOutputTokens: 300, responseOutputTokens: 700 },
      },
    },
    {
      step: { case: 'plannerResponse', value: { response: 'recent-overlap' } },
      metadata: {
        modelApiContentId: 'overlap-1',
        modelUsage: { inputTokens: 5000, cacheReadTokens: 45000, outputTokens: 500, thinkingOutputTokens: 100, responseOutputTokens: 400 },
      },
    },
  ];
  ingestTrajectoryStepsUsage(backfillHistory, 'conv-backfill', fullSteps, 0);
  const liveAfterBackfill = computeMetricsCore(
    {
      trajectorySlice: {
        totalStepsLength: 2,
        stepsSlice: { startIndex: 1, endIndexExclusive: 2 },
        stepsInSlice: [fullSteps[1]],
      },
    },
    'conv-backfill',
    { sessionUsageHistory: backfillHistory }
  );
  assert.equal(liveAfterBackfill.totalUncachedInput, 15000);
  assert.equal(liveAfterBackfill.totalCacheRead, 135000);
  assert.equal(liveAfterBackfill.totalOutput, 1500);
  assert.equal(liveAfterBackfill.totalThinkingOut, 400);
  assert.equal(liveAfterBackfill.totalResponseOut, 1100);
  assert.equal(liveAfterBackfill.totalTokens, 151500);
});

test('ingestTrajectoryStepsUsage falls back cleanly to generatorMetadata when archived steps omit modelUsage', () => {
  const history = new Map();
  const steps = [
    { step: { case: 'userInput', value: { text: 'hi' } }, metadata: {} },
    { step: { case: 'plannerResponse', value: { response: 'old' } }, metadata: {} },
    {
      step: { case: 'plannerResponse', value: { response: 'recent' } },
      metadata: {
        modelApiContentId: 'mc-recent',
        modelUsage: { inputTokens: 1200, cacheReadTokens: 8800, outputTokens: 400, thinkingOutputTokens: 100, responseOutputTokens: 300 },
      },
    },
  ];
  const genMetas = [
    {
      executionId: 'exec-old',
      stepIndices: [1],
      chatModel: {
        usage: { inputTokens: 3000, cacheReadTokens: 27000, outputTokens: 600, thinkingOutputTokens: 200, responseOutputTokens: 400 },
      },
    },
    {
      // Overlaps covered step 2: must NOT be double counted
      executionId: 'exec-recent',
      stepIndices: [2],
      chatModel: {
        usage: { inputTokens: 1200, cacheReadTokens: 8800, outputTokens: 400, thinkingOutputTokens: 100, responseOutputTokens: 300 },
      },
    },
  ];

  const summary = ingestTrajectoryStepsUsage(history, 'conv-gm-fallback', steps, 0, genMetas, 2);
  assert.equal(summary.earlyPlannerCount, 1);
  assert.equal(summary.earlyUsageCount, 1);
  assert.equal(summary.recordedSteps, 2);

  const metrics = computeMetricsCore(
    {
      trajectorySlice: {
        totalStepsLength: 3,
        stepsSlice: { startIndex: 2, endIndexExclusive: 3 },
        stepsInSlice: [steps[2]],
      },
    },
    'conv-gm-fallback',
    { sessionUsageHistory: history }
  );
  assert.equal(metrics.totalUncachedInput, 4200);
  assert.equal(metrics.totalCacheRead, 35800);
  assert.equal(metrics.totalOutput, 1000);
  assert.equal(metrics.totalTokens, 41000);
});

test('injected script finds getCascadeTrajectory above 60 fibers and retries with FULL verbosity when PROD_UI omits early modelUsage', async () => {
  const cascadeId = 'conv-deep-root';
  const calls = [];
  const fullSteps = [
    {
      step: { case: 'plannerResponse', value: { response: 'old step' } },
      metadata: {
        modelApiContentId: 'deep-old',
        generatorModel: 1525,
        modelUsage: { inputTokens: 20000, cacheReadTokens: 180000, outputTokens: 2000, thinkingOutputTokens: 500, responseOutputTokens: 1500 },
      },
    },
    {
      step: { case: 'plannerResponse', value: { response: 'recent step' } },
      metadata: {
        modelApiContentId: 'deep-recent',
        generatorModel: 1525,
        modelUsage: { inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 200, thinkingOutputTokens: 50, responseOutputTokens: 150 },
      },
    },
  ];
  const strippedSteps = [
    { step: { case: 'plannerResponse', value: { response: 'old step' } }, metadata: {} },
    fullSteps[1],
  ];

  const stateObj = {
    conversationId: cascadeId,
    trajectorySlice: {
      totalStepsLength: 2,
      stepsSlice: { startIndex: -1 },
      stepsInSlice: [fullSteps[1]],
      generatorMetadatasInSlice: [],
    },
    contextWindowUsage: { estimatedTokensUsed: 5000, maxContextTokens: 512000, tokenGroups: [] },
  };
  const provider = {
    getState: () => stateObj,
    onDidChange: () => ({ dispose: () => {} }),
  };

  // Build React fiber tree where Mz.Provider (getCascadeTrajectory) is 75 levels above chat container
  const rootFiber = {
    memoizedProps: {
      value: {
        getCascadeTrajectory: async (req) => {
          calls.push(req);
          if (req.verbosity === 3) {
            return { trajectory: { steps: fullSteps, generatorMetadata: [] } };
          }
          return { trajectory: { steps: strippedSteps, generatorMetadata: [] } };
        },
        userStatus: {
          cascadeModelConfigData: {
            clientModelConfigs: [{ label: 'Gemini 4 Hydrogen', modelOrAlias: { choice: { case: 'model', value: 1525 } } }],
          },
        },
      },
    },
    child: null,
    sibling: null,
    return: null,
  };
  const providerFiber = {
    memoizedProps: { value: { cascadeContext: { state: { agentStateProvider: provider } } } },
    return: rootFiber,
    child: null,
    sibling: null,
  };
  rootFiber.child = providerFiber;

  let topLeaf = providerFiber;
  for (let i = 0; i < 75; i++) {
    const next = { memoizedProps: {}, return: topLeaf, child: null, sibling: null };
    topLeaf.child = next;
    topLeaf = next;
  }

  function makeEl(tagName) {
    const attrs = new Map();
    return {
      tagName,
      id: '',
      children: [],
      style: {},
      classList: { contains: () => false },
      attributes: attrs,
      isConnected: true,
      parentElement: null,
      __metrics: null,
      textContent: '',
      innerHTML: '',
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      hasAttribute(k) { return attrs.has(k); },
      appendChild(ch) { ch.parentElement = this; this.children.push(ch); return ch; },
      insertBefore(ch) { ch.parentElement = this; this.children.unshift(ch); return ch; },
      append(...nodes) { for (const n of nodes) this.appendChild(n); },
      remove() {},
      closest(sel) {
        if (sel === '[data-testid="pane-titlebar-toolbar"]') return toolbarEl;
        return null;
      },
      querySelector(sel) {
        for (const ch of this.children) {
          if (sel === '[data-agy-telemetry-bar]' && ch.hasAttribute?.('data-agy-telemetry-bar')) return ch;
          if (sel.startsWith('[data-kind="') && ch.getAttribute?.('data-kind') === sel.slice(12, -2)) return ch;
          const r = ch.querySelector?.(sel);
          if (r) return r;
        }
        return null;
      },
      querySelectorAll(sel) {
        if (sel === 'div.relative.self-stretch.flex-grow.min-h-0') return [chatDiv];
        if (sel.includes('data-tel-btn')) {
          const out = [];
          for (const ch of this.children) {
            if (ch.hasAttribute?.('data-kind')) out.push(ch);
            if (ch.children) out.push(...ch.querySelectorAll(sel));
          }
          return out;
        }
        return [];
      },
      addEventListener() {},
      contains() { return false; },
    };
  }

  const rootEl = makeEl('DIV');
  rootEl.id = 'root';
  rootEl.__reactContainer$test = rootFiber;

  const toolbarEl = makeEl('DIV');
  toolbarEl.hasAttribute = (k) => k === 'data-split-overlaid';
  toolbarEl.attributes.set('data-split-overlaid', '');
  const actionGroup = makeEl('DIV');
  const moreBtn = makeEl('BUTTON');
  moreBtn.__reactFiber$test = { memoizedProps: { cascadeId }, return: null };
  const chatDiv = makeEl('DIV');
  chatDiv.__reactFiber$test = topLeaf;
  actionGroup.appendChild(moreBtn);
  toolbarEl.appendChild(actionGroup);
  toolbarEl.appendChild(chatDiv);

  let rafCb = null;
  const storageMap = new Map();
  const sandbox = {
    console,
    Map,
    Set,
    Array,
    Math,
    Number,
    String,
    Boolean,
    Object,
    JSON,
    Promise,
    Date,
    RegExp,
    AbortController,
    MutationObserver: class { observe() {} disconnect() {} },
    localStorage: {
      getItem: (k) => storageMap.get(k) ?? null,
      setItem: (k, v) => storageMap.set(k, String(v)),
    },
    location: { pathname: '/' },
    window: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    innerWidth: 1280,
    innerHeight: 800,
    requestAnimationFrame: (cb) => { rafCb = cb; return 1; },
    cancelAnimationFrame: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout,
    clearTimeout,
    document: {
      head: makeEl('HEAD'),
      body: makeEl('BODY'),
      getElementById: (id) => (id === 'root' ? rootEl : null),
      createElement: (tag) => makeEl(tag.toUpperCase()),
      querySelector: () => null,
      querySelectorAll: (sel) => {
        if (sel === 'button[data-testid="titlebar-more-actions"]') return [moreBtn];
        return [];
      },
      addEventListener() {},
    },
  };
  sandbox.window = sandbox;

  const script = buildInjectionScript('test-tok');
  vm.runInNewContext(script, sandbox, { filename: 'telemetry-inject-test.js' });

  // Wait for async backfill + verbosity: 3 retry + scheduled sync
  for (let t = 0; t < 15; t++) {
    await new Promise((r) => setTimeout(r, 15));
    if (typeof rafCb === 'function') {
      const fn = rafCb;
      rafCb = null;
      fn();
    }
  }

  try {
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ cascadeId }, { cascadeId, verbosity: 3 }]);
    const cacheBtn = toolbarEl.querySelector('[data-kind="cache"]');
    assert.ok(cacheBtn && cacheBtn.__agyMetrics);
    assert.equal(cacheBtn.__agyMetrics.totalUncachedInput, 21000);
    assert.equal(cacheBtn.__agyMetrics.totalCacheRead, 189000);
    assert.equal(cacheBtn.__agyMetrics.totalOutput, 2200);
    assert.equal(cacheBtn.__agyMetrics.totalTokens, 212200);
  } finally {
    sandbox.__agy_telemetry_dispose?.();
  }
});

test('createTranscriptReader parses transcript.jsonl safely, caches by stat, and rejects traversal IDs', async () => {
  assert.equal(isValidCascadeId('8fda43da-c706-41d8-8c82-97f84efb3c12'), true);
  assert.equal(isValidCascadeId('../etc/passwd'), false);
  assert.equal(isValidCascadeId('foo/bar'), false);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-telemetry-transcript-'));
  const cid = 'conv-jsonl-test-1';
  const logsDir = path.join(tmpRoot, cid, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const transcriptPath = path.join(logsDir, 'transcript.jsonl');

  try {
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hi' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-hydrogen-medium',
          input_tokens: 10000,
          cache_read_tokens: 40000,
          output_tokens: 500,
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          model: 'claude-sonnet-5-5-medium',
          input_tokens: 2000,
          cache_read_tokens: 18000,
          output_tokens: 300,
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const reader = createTranscriptReader({ brainDir: tmpRoot });
    assert.equal(await reader.readTranscriptSummary('../bad'), null);
    assert.equal(await reader.readTranscriptSummary('nonexistent-conv'), null);

    const first = await reader.readTranscriptSummary(cid);
    assert.ok(first);
    assert.deepEqual(first.models, ['gemini-4-hydrogen-medium', 'claude-sonnet-5-5-medium']);
    assert.deepEqual(first.steps, [
      [1, 10000, 40000, 500],
      [2, 2000, 18000, 300],
    ]);

    // Cache hit returns identical object reference when stat unchanged
    const cached = await reader.readTranscriptSummary(cid);
    assert.equal(cached, first);

    // Appending a new step invalidates signature cleanly
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-5-5-medium',
        input_tokens: 1000,
        cache_read_tokens: 9000,
        output_tokens: 200,
      }) + '\n',
      'utf8'
    );
    const updated = await reader.readTranscriptSummary(cid);
    assert.notEqual(updated.signature, first.signature);
    assert.equal(updated.steps.length, 3);
    assert.deepEqual(updated.models, ['gemini-4-hydrogen-medium', 'claude-sonnet-5-5-medium']);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('computeMetricsCore merges transcript.jsonl history with live stepsInSlice without double counting', () => {
  const cascadeId = 'conv-merge-jsonl';
  const sessionUsageHistory = new Map();
  const sessionModelHistory = new Map();
  const sessionTranscriptHistory = new Map([
    [
      cascadeId,
      {
        signature: '100:200',
        models: ['gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high'],
        steps: new Map([
          [1, { inTok: 100000, cacheReadTok: 900000, outTok: 2000 }], // early step NOT in live slice
          [5, { inTok: 5000, cacheReadTok: 45000, outTok: 600 }],    // overlaps live step 5 (live has think/resp split)
        ]),
      },
    ],
  ]);

  const liveState = {
    conversationId: cascadeId,
    trajectorySlice: {
      totalStepsLength: 6,
      stepsSlice: { startIndex: -1 },
      stepsInSlice: [
        {
          step: { case: 'plannerResponse', value: { response: 'latest' } },
          metadata: {
            modelApiContentId: 'mc-step-5',
            generatorModel: 1525,
            modelUsage: {
              inputTokens: 5000,
              cacheReadTokens: 45000,
              outputTokens: 600,
              thinkingOutputTokens: 200,
              responseOutputTokens: 400,
            },
          },
        },
      ],
      generatorMetadatasInSlice: [{ plannerConfig: { modelName: 'gemini-4-hydrogen-high' } }],
    },
    contextWindowUsage: { estimatedTokensUsed: 12000, maxContextTokens: 512000, tokenGroups: [] },
  };

  const metrics = computeMetricsCore(liveState, cascadeId, {
    sessionUsageHistory,
    sessionModelHistory,
    sessionTranscriptHistory,
    clientModelConfigs: [{ label: 'Gemini 4 Hydrogen (High)', modelOrAlias: { choice: { case: 'model', value: 1525 } } }],
  });

  // Step 1 (from transcript) + Step 5 (from live slice, NOT double-counted from transcript)
  assert.equal(metrics.totalUncachedInput, 105000);
  assert.equal(metrics.totalCacheRead, 945000);
  assert.equal(metrics.totalOutput, 2600);
  assert.equal(metrics.totalThinkingOut, 200);
  assert.equal(metrics.totalResponseOut, 400);
  assert.equal(metrics.totalTokens, 1052600);
  assert.deepEqual(metrics.modelNames, ['gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high']);
});

test('CdpController handles Runtime.bindingCalled transcript requests and pushes updates to the page', async () => {
  const sentExprs = [];
  const baseHarness = createFakeWsFactory({
    onSend: (ws, msg) => {
      if (msg.id === 1) ws.emitMessage({ id: 1, result: { result: { value: true } } });
      else if (msg.id === 4) ws.emitMessage({ id: 4, result: {} });
      else if (msg.method === 'Runtime.evaluate' && msg.id >= 100) sentExprs.push(msg.params.expression);
    },
  });

  const controller = new CdpController({
    script: '/* noop */',
    requestedPort: 9444,
    transcriptToken: 'tok-123',
    onTranscriptRequest: async (cid) => ({
      cascadeId: cid,
      signature: '123:456',
      steps: [[1, 100, 200, 50]],
      models: ['gemini-4-hydrogen-high'],
    }),
    json: async (port, route) => {
      if (route === '/json/version') return { webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/b1` };
      if (route === '/json/list') return [{ id: 'p1', type: 'page', title: 'chat', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/p1` }];
      return null;
    },
    WebSocketImpl: baseHarness.FakeWebSocket,
    log: () => {},
  });

  try {
    await controller.poll({ forceHttpCheck: true });
    await new Promise((r) => setTimeout(r, 20));
    const pageWs = baseHarness.created.find((w) => w.url.includes('/devtools/page/p1'));
    assert.ok(pageWs);

    // Emit Runtime.bindingCalled from the injected page
    pageWs.emitMessage({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agyTelemetryFetchTranscript',
        payload: JSON.stringify({ cascadeId: 'conv-cdp-1', haveSig: '' }),
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sentExprs.length, 1);
    assert.match(sentExprs[0], /__agy_telemetry_apply_transcript\("tok-123"/);
    assert.match(sentExprs[0], /"cascadeId":"conv-cdp-1"/);

    // Same signature already held by the page -> skip redundant push
    pageWs.emitMessage({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agyTelemetryFetchTranscript',
        payload: JSON.stringify({ cascadeId: 'conv-cdp-1', haveSig: '123:456' }),
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sentExprs.length, 1);
  } finally {
    controller.stop();
  }
});

test('buildCompactItems, canTriggerCompact, and context popover hint work as expected', () => {
  const customCompactInfo = {
    $typeName: 'exa.codeium_common_pb.SlashCommandInfo',
    name: 'compact',
    type: 1,
    icon: 'collapse_all',
  };
  const fromCatalog = buildCompactItems([
    { title: 'goal', info: { name: 'goal', type: 1 } },
    { title: 'compact', info: customCompactInfo },
  ]);
  assert.equal(fromCatalog.length, 1);
  assert.equal(fromCatalog[0].chunk.case, 'item');
  assert.equal(fromCatalog[0].chunk.value.scopeItem.case, 'slashCommand');
  assert.deepEqual(fromCatalog[0].chunk.value.scopeItem.value.info, customCompactInfo);
  assert.deepEqual(fromCatalog[0].chunk.value.scopeItem.value.argumentValues, {});

  const fallback = buildCompactItems([]);
  assert.equal(fallback[0].chunk.value.scopeItem.value.info.name, 'compact');
  assert.equal(fallback[0].chunk.value.scopeItem.value.info.type, 1);
  assert.equal(fallback[0].chunk.value.scopeItem.value.info.icon, 'collapse_all');

  assert.equal(canTriggerCompact(null).code, 'no-conversation');
  assert.equal(canTriggerCompact({ conversationId: '_new' }).code, 'no-conversation');
  assert.equal(canTriggerCompact({ conversationId: 'c1', status: 2, trajectorySlice: { totalStepsLength: 2 } }).code, 'busy');
  assert.equal(canTriggerCompact({ conversationId: 'c1', status: 3, trajectorySlice: { totalStepsLength: 2 } }).code, 'busy');
  assert.equal(canTriggerCompact({ conversationId: 'c1', status: 4, trajectorySlice: { totalStepsLength: 2 } }).code, 'busy');
  assert.equal(canTriggerCompact({ conversationId: 'c1', status: 1, trajectorySlice: { totalStepsLength: 0 } }).code, 'empty');
  assert.equal(
    canTriggerCompact({ conversationId: 'c1', status: 1, trajectorySlice: { totalStepsLength: 3 } }, { sendDisabledReason: 'Select model' }).code,
    'disabled'
  );
  assert.deepEqual(canTriggerCompact({ conversationId: 'c1', status: 1, trajectorySlice: { totalStepsLength: 3 } }, {}), { ok: true });

  const metrics = computeMetricsCore(
    {
      conversationId: 'c-hint',
      contextWindowUsage: { estimatedTokensUsed: 5000, maxContextTokens: 100000, tokenGroups: [] },
    },
    'c-hint'
  );
  const popHtml = renderPopoverHtmlCore('context', metrics);
  assert.match(popHtml, /双击上下文百分比按钮可快速压缩 \(\/compact\)/);
});

test('double-clicking context pill invokes native /compact via composer sendQueuedMessage and respects busy/cooldown guards', async () => {
  const cascadeId = 'conv-dbl-compact';
  const sentPayloads = [];
  const compactInfo = {
    $typeName: 'exa.codeium_common_pb.SlashCommandInfo',
    name: 'compact',
    type: 1,
    icon: 'collapse_all',
  };
  let stateObj = {
    conversationId: cascadeId,
    status: 1, // IDLE
    trajectorySlice: {
      totalStepsLength: 4,
      stepsSlice: { startIndex: 0 },
      stepsInSlice: [
        { step: { case: 'userInput', value: { text: 'hello' } }, metadata: {} },
        { step: { case: 'plannerResponse', value: { response: 'hi' } }, metadata: {} },
      ],
      generatorMetadatasInSlice: [],
    },
    contextWindowUsage: { estimatedTokensUsed: 32000, maxContextTokens: 100000, tokenGroups: [] },
  };
  const provider = {
    getState: () => stateObj,
    onDidChange: () => ({ dispose: () => {} }),
  };

  function makeInteractiveEl(tagName) {
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName,
      id: '',
      title: '',
      children: [],
      style: {},
      classList: { contains: () => false },
      attributes: attrs,
      isConnected: true,
      parentElement: null,
      textContent: '',
      innerHTML: '',
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      hasAttribute(k) { return attrs.has(k); },
      appendChild(ch) { ch.parentElement = this; this.children.push(ch); return ch; },
      insertBefore(ch) { ch.parentElement = this; this.children.unshift(ch); return ch; },
      append(...nodes) { for (const n of nodes) this.appendChild(n); },
      remove() {},
      getBoundingClientRect() { return { left: 900, right: 980, top: 10, bottom: 36, width: 80, height: 26 }; },
      closest(sel) {
        if (sel === '[data-testid="pane-titlebar-toolbar"]') return toolbarEl;
        if (sel === '[data-agy-telemetry-bar]') return toolbarEl.querySelector(sel);
        return null;
      },
      querySelector(sel) {
        for (const ch of this.children) {
          if (sel === '[data-agy-telemetry-bar]' && ch.hasAttribute?.('data-agy-telemetry-bar')) return ch;
          if (sel.startsWith('[data-kind="') && ch.getAttribute?.('data-kind') === sel.slice(12, -2)) return ch;
          const r = ch.querySelector?.(sel);
          if (r) return r;
        }
        return null;
      },
      querySelectorAll(sel) {
        if (sel === 'div.relative.self-stretch.flex-grow.min-h-0') return [chatDiv];
        if (sel === '[contenteditable="true"][data-lexical-editor="true"]') return [editorEl];
        return [];
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      async dispatch(type, evt = {}) {
        const event = {
          type,
          button: 0,
          detail: type === 'dblclick' ? 2 : 1,
          preventDefault() {},
          stopPropagation() {},
          ...evt,
        };
        for (const fn of listeners.get(type) || []) {
          await fn(event);
        }
      },
      contains() { return false; },
    };
    return el;
  }

  const rootEl = makeInteractiveEl('DIV');
  rootEl.id = 'root';
  const paneEl = makeInteractiveEl('DIV');
  paneEl.hasAttribute = (k) => k === 'data-split-overlaid';
  paneEl.attributes.set('data-split-overlaid', '');

  const toolbarEl = makeInteractiveEl('DIV');
  const actionGroup = makeInteractiveEl('DIV');
  const moreBtn = makeInteractiveEl('BUTTON');
  moreBtn.__reactFiber$test = { memoizedProps: { cascadeId }, return: null };
  const chatDiv = makeInteractiveEl('DIV');
  chatDiv.__reactFiber$test = {
    memoizedProps: { value: { cascadeContext: { state: { agentStateProvider: provider } } } },
    return: null,
  };
  const editorEl = makeInteractiveEl('DIV');
  editorEl.__reactFiber$test = {
    memoizedProps: {},
    return: {
      memoizedProps: {
        cascadeId,
        slashCommandItems: [{ title: 'compact', info: compactInfo }],
        sendQueuedMessage: async (payload) => {
          sentPayloads.push(payload);
          return { status: 'sent', cascadeId };
        },
      },
      return: null,
    },
  };

  actionGroup.appendChild(moreBtn);
  toolbarEl.appendChild(actionGroup);
  paneEl.appendChild(toolbarEl);
  paneEl.appendChild(chatDiv);
  paneEl.appendChild(editorEl);

  const bodyEl = makeInteractiveEl('BODY');
  const createdById = new Map();
  let rafCb = null;

  const sandbox = {
    console,
    Map,
    Set,
    Array,
    Math,
    Number,
    String,
    Boolean,
    Object,
    JSON,
    Promise,
    Date,
    RegExp,
    AbortController,
    MutationObserver: class { observe() {} disconnect() {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    location: { pathname: '/' },
    window: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    innerWidth: 1280,
    innerHeight: 800,
    requestAnimationFrame: (cb) => { rafCb = cb; return 1; },
    cancelAnimationFrame: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout,
    clearTimeout,
    document: {
      head: makeInteractiveEl('HEAD'),
      body: bodyEl,
      getElementById: (id) => (id === 'root' ? rootEl : (createdById.get(id) ?? null)),
      createElement: (tag) => {
        const el = makeInteractiveEl(tag.toUpperCase());
        return new Proxy(el, {
          set(target, prop, value) {
            target[prop] = value;
            if (prop === 'id' && value) createdById.set(value, el);
            return true;
          },
        });
      },
      querySelector: () => null,
      querySelectorAll: (sel) => {
        if (sel === 'button[data-testid="titlebar-more-actions"]') return [moreBtn];
        if (sel === '[contenteditable="true"][data-lexical-editor="true"]') return [editorEl];
        return [];
      },
      addEventListener() {},
    },
  };
  sandbox.window = sandbox;

  const script = buildInjectionScript('test-tok-dbl');
  vm.runInNewContext(script, sandbox, { filename: 'telemetry-dblclick-test.js' });
  if (typeof rafCb === 'function') rafCb();

  try {
    const ctxBtn = toolbarEl.querySelector('[data-kind="context"]');
    assert.ok(ctxBtn);
    assert.match(ctxBtn.title, /双击/);

    // 1. Busy state refuses to interrupt running AI
    stateObj = { ...stateObj, status: 2 };
    await ctxBtn.dispatch('dblclick');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sentPayloads.length, 0);
    const toastBusy = sandbox.document.getElementById('agy-telemetry-toast');
    assert.ok(toastBusy);
    assert.match(toastBusy.innerHTML, /正在生成中/);

    // 2. Idle state triggers native /compact via sendQueuedMessage
    stateObj = { ...stateObj, status: 1 };
    await ctxBtn.dispatch('dblclick');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sentPayloads.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(sentPayloads[0].media)), []);
    assert.equal(sentPayloads[0].items[0].chunk.case, 'item');
    assert.equal(sentPayloads[0].items[0].chunk.value.scopeItem.case, 'slashCommand');
    assert.deepEqual(JSON.parse(JSON.stringify(sentPayloads[0].items[0].chunk.value.scopeItem.value.info)), compactInfo);
    assert.match(sandbox.document.getElementById('agy-telemetry-toast').innerHTML, /\/compact/);

    // 3. Immediate duplicate double-click within cooldown is ignored
    await ctxBtn.dispatch('dblclick');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sentPayloads.length, 1);
  } finally {
    sandbox.__agy_telemetry_dispose?.();
  }
});

test('cloud session without contextWindowUsage estimates ctxUsed, ctxMax, instructionTokens, and expanded chat breakdown', () => {
  const cloudState = {
    conversationId: 'cloud-sess-1',
    turns: [{ startStepIndex: 0 }],
    trajectorySlice: {
      totalStepsLength: 5,
      stepsSlice: { startIndex: 0 },
      generatorMetadatasInSlice: [
        {
          plannerConfig: { planModel: 1532, modelName: 'Gemini 4 Neon (High)' },
        },
      ],
      stepsInSlice: [
        {
          step: { case: 'userInput', value: { userResponse: 'A'.repeat(3800) } },
        },
        {
          step: { case: 'plannerResponse', value: { response: 'B'.repeat(1200) } },
          metadata: {
            generatorModel: 326,
            modelInfo: { modelName: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)', maxTokens: 1048576 },
            modelUsage: { inputTokens: '23000', cacheReadTokens: '0', outputTokens: '500', thinkingOutputTokens: '100', responseOutputTokens: '400' },
            createdAt: { seconds: 1000, nanos: 0 },
            viewableAt: { seconds: 1001, nanos: 0 },
            finishedGeneratingAt: { seconds: 1003, nanos: 0 },
          },
        },
        {
          step: { case: 'runCommand', value: { commandLine: 'ls', output: 'C'.repeat(4000) } },
          metadata: { startedAt: { seconds: 1004, nanos: 0 }, completedAt: { seconds: 1006, nanos: 0 } },
        },
        {
          step: { case: 'plannerResponse', value: { response: 'D'.repeat(2400) } },
          metadata: {
            generatorModel: 326,
            modelInfo: { modelName: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)', maxTokens: 1048576 },
            modelUsage: { inputTokens: '10000', cacheReadTokens: '460000', outputTokens: '807', thinkingOutputTokens: '207', responseOutputTokens: '600' },
            createdAt: { seconds: 1007, nanos: 0 },
            viewableAt: { seconds: 1008, nanos: 0 },
            finishedGeneratingAt: { seconds: 1011, nanos: 0 },
          },
        },
        {
          // Streaming step without modelUsage yet must not wipe out latest known context usage
          step: { case: 'plannerResponse', value: { response: '' } },
          metadata: { generatorModel: 326, createdAt: { seconds: 1012, nanos: 0 } },
        },
      ],
    },
  };

  const sessionUsageHistory = new Map();
  const sessionStepHistory = new Map();
  const m = computeMetricsCore(cloudState, 'cloud-sess-1', {
    sessionUsageHistory,
    sessionStepHistory,
    now: 1013000,
  });

  // 10000 + 460000 + 807 = 470807; 470807 / 1048576 ~= 45%
  assert.equal(m.ctxUsed, 470807);
  assert.equal(m.ctxMax, 1048576);
  assert.equal(m.ctxPct, 45);
  assert.equal(m.ctxEstimated, true);
  // Step 0 userInput ~3800/3.8 = 1000 -> instructionTokens = 23000 - 1000 = 22000
  assert.equal(m.instructionTokens, 22000);
  assert.equal(m.chatTokens, 470807 - 22000);
  assert.equal(m.chatEstimate.hasEstimate, true);
  assert.equal(m.chatEstimate.userTokens + m.chatEstimate.modelTokens + m.chatEstimate.toolTokens, m.chatTokens);
  assert.equal(m.modelName, 'gemini-4-neon-high');

  const html = renderPopoverHtmlCore('context', m, { expandedKey: 'chat' });
  assert.match(html, /上下文已用/);
  assert.match(html, /推算/);
  assert.match(html, /45%/);
  assert.match(html, /~471K \/ 1M/);
  assert.match(html, /指令与工具 \(估算\)/);
  assert.match(html, /~22K/);
  assert.match(html, /对话消息/);
  assert.match(html, /用户输入 \(估算\)/);
  assert.match(html, /模型回复 \(估算\)/);
  assert.match(html, /工具记录 \(估算\)/);
  assert.match(html, /gemini-4-neon-high/);
});

test('injected script falls back to createAgentStateProviderForConvo + requestPageUpdate when cloud getCascadeTrajectory is unimplemented', async () => {
  const cascadeId = 'cloud-backfill-1';
  const allSteps = [
    {
      step: { case: 'userInput', value: { userResponse: 'U'.repeat(1900) } },
    },
    {
      step: { case: 'plannerResponse', value: { response: 'P1'.repeat(600) } },
      metadata: {
        generatorModel: 326,
        modelInfo: { modelName: 'gemini-4-hydrogen-high', maxTokens: 1048576 },
        modelUsage: { inputTokens: '16500', cacheReadTokens: '0', outputTokens: '400' },
        createdAt: { seconds: 100, nanos: 0 },
        viewableAt: { seconds: 101, nanos: 0 },
        finishedGeneratingAt: { seconds: 103, nanos: 0 },
      },
    },
    {
      step: { case: 'runCommand', value: { output: 'T1'.repeat(1500) } },
      metadata: { startedAt: { seconds: 104, nanos: 0 }, completedAt: { seconds: 107, nanos: 0 } },
    },
    {
      step: { case: 'userInput', value: { userResponse: 'U2'.repeat(500) } },
    },
    {
      step: { case: 'plannerResponse', value: { response: 'P2'.repeat(1200) } },
      metadata: {
        generatorModel: 326,
        modelInfo: { modelName: 'gemini-4-hydrogen-high', maxTokens: 1048576 },
        modelUsage: { inputTokens: '4000', cacheReadTokens: '200000', outputTokens: '500' },
        createdAt: { seconds: 110, nanos: 0 },
        viewableAt: { seconds: 111, nanos: 0 },
        finishedGeneratingAt: { seconds: 114, nanos: 0 },
      },
    },
  ];

  let uiState = {
    conversationId: cascadeId,
    turns: [{ startStepIndex: 0 }], // partial turns on cloud
    trajectorySlice: {
      totalStepsLength: 5,
      stepsSlice: { startIndex: 3 },
      generatorMetadatasInSlice: [{ plannerConfig: { planModel: 1525, modelName: 'Gemini 4 Hydrogen (High)' } }],
      stepsInSlice: allSteps.slice(3),
    },
  };

  const uiProvider = {
    getState: () => uiState,
    onDidChange: () => ({ dispose() {} }),
  };

  let tempDisposed = false;
  let pageRequested = false;
  const pageRequests = [];

  function createStreamProvider() {
    let curSliceStart = 3;
    let curSteps = allSteps.slice(3);
    const listeners = new Set();
    const prov = {
      getState: () => ({
        conversationId: cascadeId,
        trajectorySlice: {
          totalStepsLength: 5,
          stepsSlice: { startIndex: curSliceStart },
          generatorMetadatasInSlice: uiState.trajectorySlice.generatorMetadatasInSlice,
          stepsInSlice: curSteps,
        },
      }),
      onDidChange: (cb) => {
        listeners.add(cb);
        return { dispose: () => listeners.delete(cb) };
      },
      requestPageUpdate: async (bounds) => {
        pageRequested = true;
        pageRequests.push(bounds);
        curSliceStart = bounds.startIndex;
        curSteps = allSteps.slice(bounds.startIndex, bounds.endIndexExclusive);
        const st = prov.getState();
        for (const cb of listeners) cb(st);
        return {};
      },
      dispose: () => {
        tempDisposed = true;
        listeners.clear();
      },
    };
    return prov;
  }

  function makeEl(tagName) {
    const attrs = new Map();
    const listeners = new Map();
    return {
      tagName,
      id: '',
      title: '',
      children: [],
      style: {},
      classList: { contains: () => false },
      attributes: attrs,
      isConnected: true,
      parentElement: null,
      textContent: '',
      innerHTML: '',
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      hasAttribute(k) { return attrs.has(k); },
      appendChild(ch) { ch.parentElement = this; this.children.push(ch); return ch; },
      insertBefore(ch) { ch.parentElement = this; this.children.unshift(ch); return ch; },
      remove() {},
      getBoundingClientRect() { return { left: 900, right: 980, top: 10, bottom: 36, width: 80, height: 26 }; },
      closest(sel) {
        if (sel === '[data-testid="pane-titlebar-toolbar"]') return toolbarEl;
        return null;
      },
      querySelector(sel) {
        for (const ch of this.children) {
          if (sel === '[data-agy-telemetry-bar]' && ch.hasAttribute?.('data-agy-telemetry-bar')) return ch;
          if (sel.startsWith('[data-kind="') && ch.getAttribute?.('data-kind') === sel.slice(12, -2)) return ch;
          const r = ch.querySelector?.(sel);
          if (r) return r;
        }
        return null;
      },
      querySelectorAll(sel) {
        if (sel === 'div.relative.self-stretch.flex-grow.min-h-0') return [chatDiv];
        return [];
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
    };
  }

  const rootEl = makeEl('DIV');
  rootEl.id = 'root';
  const paneEl = makeEl('DIV');
  paneEl.hasAttribute = (k) => k === 'data-split-overlaid';
  const toolbarEl = makeEl('DIV');
  const actionGroup = makeEl('DIV');
  const moreBtn = makeEl('BUTTON');
  moreBtn.__reactFiber$test = { memoizedProps: { cascadeId }, return: null };
  const chatDiv = makeEl('DIV');
  chatDiv.__reactFiber$test = {
    memoizedProps: {
      value: {
        getCascadeTrajectory: async () => {
          throw new Error('ConnectError: [unimplemented] unimplemented: cloudproxy: GetConversation: unimplemented');
        },
        createAgentStateProviderForConvo: () => createStreamProvider(),
        cascadeContext: { state: { agentStateProvider: uiProvider } },
      },
    },
    return: null,
  };

  actionGroup.appendChild(moreBtn);
  toolbarEl.appendChild(actionGroup);
  paneEl.appendChild(toolbarEl);
  paneEl.appendChild(chatDiv);

  const createdById = new Map();
  const rafQueue = [];
  const sandbox = {
    console,
    Map,
    Set,
    Array,
    Math,
    Number,
    String,
    Boolean,
    Object,
    JSON,
    Promise,
    Date,
    RegExp,
    AbortController,
    MutationObserver: class { observe() {} disconnect() {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    location: { pathname: '/' },
    window: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    innerWidth: 1280,
    innerHeight: 800,
    requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
    cancelAnimationFrame: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout,
    clearTimeout,
    document: {
      head: makeEl('HEAD'),
      body: makeEl('BODY'),
      getElementById: (id) => (id === 'root' ? rootEl : (createdById.get(id) ?? null)),
      createElement: (tag) => {
        const el = makeEl(tag.toUpperCase());
        return new Proxy(el, {
          set(target, prop, value) {
            target[prop] = value;
            if (prop === 'id' && value) createdById.set(value, el);
            return true;
          },
        });
      },
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === 'button[data-testid="titlebar-more-actions"]' ? [moreBtn] : []),
      addEventListener() {},
    },
  };
  sandbox.window = sandbox;

  const script = buildInjectionScript('test-tok-cloud');
  vm.runInNewContext(script, sandbox, { filename: 'telemetry-cloud-backfill-test.js' });

  try {
    // Wait for async backfill + scheduled rAF sync
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 20));
      while (rafQueue.length > 0) {
        const cb = rafQueue.shift();
        cb();
      }
    }

    assert.equal(pageRequested, true);
    assert.deepEqual(JSON.parse(JSON.stringify(pageRequests[0])), { startIndex: 0, endIndexExclusive: 3 });
    assert.equal(tempDisposed, true);

    const ctxBtn = toolbarEl.querySelector('[data-kind="context"]');
    assert.ok(ctxBtn);
    const m = ctxBtn.__agyMetrics;
    assert.ok(m);
    // Latest planner: 4000 + 200000 + 500 = 204500; / 1048576 ~= 20%
    assert.equal(m.ctxUsed, 204500);
    assert.equal(m.ctxMax, 1048576);
    assert.equal(m.ctxPct, 20);
    assert.equal(m.ctxEstimated, true);
    // Full session totals across all 5 steps: 16500+4000=20500 uncached, 200000 cacheRead, 400+500=900 out
    assert.equal(m.totalUncachedInput, 20500);
    assert.equal(m.totalCacheRead, 200000);
    assert.equal(m.totalOutput, 900);
    // Step 0 userInput ~1900/3.8=500 -> instructionTokens = 16500 - 500 = 16000
    assert.equal(m.instructionTokens, 16000);
    assert.equal(m.chatTokens, 204500 - 16000);
    assert.equal(m.turns, 2);
    assert.ok(m.chatEstimate.userTokens > 0);
    assert.ok(m.chatEstimate.modelTokens > 0);
    assert.ok(m.chatEstimate.toolTokens > 0);
    assert.equal(m.totalToolMs, 3000);
    assert.equal(m.totalModelMs, 7000);
  } finally {
    sandbox.__agy_telemetry_dispose?.();
  }
});
