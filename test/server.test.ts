import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { Config } from '../src/config.ts';
import { FactLedger } from '../src/ledger.ts';
import { Metrics } from '../src/metrics.ts';
import { SerialQueue } from '../src/queue.ts';
import { createApp } from '../src/server.ts';
import { UpstreamClient } from '../src/upstream.ts';
import { startMockUpstream } from './helpers/mock-upstream.ts';
import type { MockUpstream } from './helpers/mock-upstream.ts';

type Stack = {
  url: string;
  ledgerPath: string;
  ledger: FactLedger;
  upstream: MockUpstream;
  close: () => Promise<void>;
};

async function startStack(options: { maxQueueDepth?: number; token?: string | null; upstreamDelayMs?: number } = {}): Promise<Stack> {
  const upstream = await startMockUpstream();
  upstream.setDelay(options.upstreamDelayMs ?? 0);
  const dir = await mkdtemp(join(tmpdir(), 'bridge-server-'));
  const config: Config = {
    host: '127.0.0.1',
    port: 0,
    ledgerPath: join(dir, 'ledger.jsonl'),
    ledgerKey: 'integration-key-123456',
    upstreamBaseUrl: upstream.url,
    upstreamApiKey: null,
    upstreamModel: 'mock-1',
    requestTimeoutMs: 5000,
    maxQueueDepth: options.maxQueueDepth ?? 8,
    adapterToken: options.token ?? null,
  };
  const ledger = new FactLedger(config.ledgerPath, config.ledgerKey);
  await ledger.open();
  const metrics = new Metrics();
  const queue = new SerialQueue(config.maxQueueDepth, config.requestTimeoutMs);
  const client = new UpstreamClient(config.upstreamBaseUrl, null, config.requestTimeoutMs);
  const server = createApp({ config, ledger, upstream: client, queue, metrics });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    ledgerPath: config.ledgerPath,
    ledger,
    upstream,
    close: async () => {
      await new Promise<void>((resolve) => (server as Server).close(() => resolve()));
      await ledger.close();
      await upstream.close();
    },
  };
}

let current: Stack | null = null;

afterEach(async () => {
  if (current) {
    await current.close();
    current = null;
  }
});

async function chat(stack: Stack, content: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${stack.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model: 'mock-1', messages: [{ role: 'user', content }] }),
  });
}

describe('bridge server', () => {
  it('serves liveness and readiness once the upstream answers', async () => {
    current = await startStack();
    const health = await fetch(`${current.url}/healthz`);
    assert.equal(health.status, 200);
    const ready = await fetch(`${current.url}/readyz`);
    assert.equal(ready.status, 200);
    assert.deepEqual(await ready.json(), { status: 'ready' });
  });

  it('proxies a chat completion and records one ledger fact', async () => {
    current = await startStack();
    const response = await chat(current, 'hello');
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      object: string;
      choices: { message: { content: string } }[];
      model: string;
    };
    assert.equal(body.object, 'chat.completion');
    assert.equal(body.choices[0].message.content, 'echo:hello');
    assert.ok(response.headers.get('x-request-id'));
    const facts = (await readFile(current.ledgerPath, 'utf8')).trim().split('\n');
    assert.equal(facts.length, 1);
  });

  it('rejects malformed bodies with 400 and records nothing', async () => {
    current = await startStack();
    const response = await fetch(`${current.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    });
    assert.equal(response.status, 400);
    const raw = await readFile(current!.ledgerPath, 'utf8').catch(() => '');
    assert.equal(raw.trim(), '');
  });

  it('maps upstream failures to 502 without writing a fact', async () => {
    current = await startStack();
    current.upstream.setFailStatus(500);
    const response = await chat(current, 'fail please');
    assert.equal(response.status, 502);
    const raw = await readFile(current!.ledgerPath, 'utf8').catch(() => '');
    assert.equal(raw.trim(), '');
  });

  it('returns 429 when the queue is full', async () => {
    current = await startStack({ maxQueueDepth: 1, upstreamDelayMs: 400 });
    const first = chat(current, 'slow').catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const second = await chat(current, 'second');
    assert.equal(second.status, 429);
    await first;
  });

  it('fails readiness closed when the ledger is tampered with', async () => {
    current = await startStack();
    await chat(current, 'one fact');
    const raw = await readFile(current.ledgerPath, 'utf8');
    await writeFile(current.ledgerPath, raw.replace(/"status":200/, '"status":201'));
    const ready = await fetch(`${current.url}/readyz`);
    assert.equal(ready.status, 503);
    const body = (await ready.json()) as { reason: string };
    assert.match(body.reason, /ledger/);
  });

  it('requires a bearer token on /v1 routes when configured', async () => {
    current = await startStack({ token: 'secret-token-123' });
    const denied = await chat(current, 'no token');
    assert.equal(denied.status, 401);
    const allowed = await chat(current, 'with token', { authorization: 'Bearer secret-token-123' });
    assert.equal(allowed.status, 200);
  });

  it('exposes Prometheus metrics', async () => {
    current = await startStack();
    await chat(current, 'metrics');
    const response = await fetch(`${current.url}/metrics`);
    const text = await response.text();
    assert.match(text, /requests_total\{route="\/v1\/chat\/completions",status="200"\} 1/);
    assert.match(text, /queue_depth 0/);
    assert.match(text, /request_duration_ms_count 1/);
  });
});
