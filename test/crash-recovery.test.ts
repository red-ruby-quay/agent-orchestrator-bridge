import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { verifyLedgerFile } from '../src/ledger.ts';
import { startMockUpstream } from './helpers/mock-upstream.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const LEDGER_KEY = 'crash-test-key-1234567890';

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function waitReady(url: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/readyz`, { signal: AbortSignal.timeout(500) });
      if (response.status === 200) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`bridge did not become ready within ${timeoutMs} ms`);
}

type Bridge = { url: string; child: ChildProcess };

async function startBridge(ledgerPath: string, upstreamUrl: string): Promise<Bridge> {
  const port = await freePort();
  const child = spawn(process.execPath, ['src/main.ts'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      LEDGER_PATH: ledgerPath,
      LEDGER_HMAC_KEY: LEDGER_KEY,
      UPSTREAM_BASE_URL: upstreamUrl,
      UPSTREAM_MODEL: 'mock-1',
      REQUEST_TIMEOUT_MS: '10000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', () => undefined);
  child.stderr?.on('data', () => undefined);
  const url = `http://127.0.0.1:${port}`;
  await waitReady(url);
  return { url, child };
}

async function stopBridge(bridge: Bridge): Promise<void> {
  if (bridge.child.exitCode !== null) return;
  bridge.child.kill('SIGKILL');
  await once(bridge.child, 'exit');
}

test('survives SIGKILL mid-flight and keeps the ledger consistent', async () => {
  const upstream = await startMockUpstream();
  const dir = await mkdtemp(join(tmpdir(), 'bridge-crash-'));
  const ledgerPath = join(dir, 'ledger.jsonl');
  let bridge = await startBridge(ledgerPath, upstream.url);

  try {
    const first = await fetch(`${bridge.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-1', messages: [{ role: 'user', content: 'before crash' }] }),
    });
    assert.equal(first.status, 200);
    assert.equal((await verifyLedgerFile(ledgerPath, LEDGER_KEY)).count, 1);

    upstream.setDelay(2000);
    const inFlight = fetch(`${bridge.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-1', messages: [{ role: 'user', content: 'during crash' }] }),
    }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 250));
    bridge.child.kill('SIGKILL');
    await once(bridge.child, 'exit');
    await inFlight;

    const afterCrash = await verifyLedgerFile(ledgerPath, LEDGER_KEY);
    assert.equal(afterCrash.ok, true);
    assert.equal(afterCrash.count, 1);

    upstream.setDelay(0);
    bridge = await startBridge(ledgerPath, upstream.url);
    const second = await fetch(`${bridge.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-1', messages: [{ role: 'user', content: 'after restart' }] }),
    });
    assert.equal(second.status, 200);
    const final = await verifyLedgerFile(ledgerPath, LEDGER_KEY);
    assert.equal(final.ok, true);
    assert.equal(final.count, 2);
  } finally {
    await stopBridge(bridge);
    await upstream.close();
  }
});

test('a torn trailing record is truncated on the next start', async () => {
  const upstream = await startMockUpstream();
  const dir = await mkdtemp(join(tmpdir(), 'bridge-torn-'));
  const ledgerPath = join(dir, 'ledger.jsonl');
  let bridge = await startBridge(ledgerPath, upstream.url);
  try {
    await fetch(`${bridge.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-1', messages: [{ role: 'user', content: 'durable' }] }),
    });
    await stopBridge(bridge);

    const { appendFile } = await import('node:fs/promises');
    await appendFile(ledgerPath, '{"seq":2,"ts":"2026-01-01T00:00:00.000Z","type":"ch');

    const torn = await verifyLedgerFile(ledgerPath, LEDGER_KEY);
    assert.equal(torn.ok, true);
    assert.equal(torn.torn, true);
    assert.equal(torn.count, 1);

    bridge = await startBridge(ledgerPath, upstream.url);
    const after = await fetch(`${bridge.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-1', messages: [{ role: 'user', content: 'after torn' }] }),
    });
    assert.equal(after.status, 200);
    const final = await verifyLedgerFile(ledgerPath, LEDGER_KEY);
    assert.equal(final.ok, true);
    assert.equal(final.count, 2);
  } finally {
    await stopBridge(bridge);
    await upstream.close();
  }
});
