import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Config } from './config.ts';
import type { FactLedger } from './ledger.ts';
import type { Metrics } from './metrics.ts';
import { JobTimeoutError, QueueOverflowError } from './queue.ts';
import type { SerialQueue } from './queue.ts';
import { UpstreamError } from './upstream.ts';
import type { ChatMessage, UpstreamClient } from './upstream.ts';

export type AppDeps = {
  config: Config;
  ledger: FactLedger;
  upstream: UpstreamClient;
  queue: SerialQueue;
  metrics: Metrics;
};

const MAX_BODY_BYTES = 1024 * 1024;

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function sendJson(response: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  response.end(payload);
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error('request body too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isValidMessages(value: unknown): value is ChatMessage[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every(
    (item) =>
      typeof item === 'object' &&
      item !== null &&
      typeof (item as ChatMessage).role === 'string' &&
      ['system', 'user', 'assistant'].includes((item as ChatMessage).role) &&
      typeof (item as ChatMessage).content === 'string',
  );
}

export function createApp(deps: AppDeps) {
  const { config, ledger, upstream, queue, metrics } = deps;
  queue.onDepthChange = (depth) => metrics.setGauge('queue_depth', depth);
  let upstreamHealthy = false;
  let lastProbe = 0;

  async function probeUpstream(): Promise<boolean> {
    const now = Date.now();
    if (now - lastProbe < 2000) return upstreamHealthy;
    lastProbe = now;
    try {
      await upstream.listModels();
      upstreamHealthy = true;
    } catch {
      upstreamHealthy = false;
      metrics.incCounter('upstream_errors_total', { kind: 'probe' });
    }
    return upstreamHealthy;
  }

  async function readiness(): Promise<{ ready: boolean; reason?: string }> {
    const report = await ledger.verify();
    if (!report.ok) return { ready: false, reason: `ledger: ${report.error}` };
    if (!(await probeUpstream())) return { ready: false, reason: 'upstream unreachable' };
    return { ready: true };
  }

  function authorized(request: IncomingMessage): boolean {
    if (!config.adapterToken) return true;
    const header = request.headers.authorization ?? '';
    const expected = `Bearer ${config.adapterToken}`;
    if (header.length !== expected.length) return false;
    return timingSafeEqual(Buffer.from(header), Buffer.from(expected));
  }

  async function handleChat(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const startedAt = Date.now();
    const requestId = randomUUID();
    const state = await readiness();
    if (!state.ready) {
      metrics.incCounter('requests_total', { route: '/v1/chat/completions', status: '503' });
      sendJson(response, 503, { error: { message: `not ready: ${state.reason}`, type: 'not_ready' } });
      return;
    }
    let body: { model?: string; messages?: unknown; temperature?: number; max_tokens?: number };
    try {
      body = JSON.parse(await readBody(request)) as typeof body;
    } catch {
      metrics.incCounter('requests_total', { route: '/v1/chat/completions', status: '400' });
      sendJson(response, 400, { error: { message: 'invalid JSON body', type: 'invalid_request' } });
      return;
    }
    if (!isValidMessages(body.messages)) {
      metrics.incCounter('requests_total', { route: '/v1/chat/completions', status: '400' });
      sendJson(response, 400, { error: { message: 'messages must be a non-empty array', type: 'invalid_request' } });
      return;
    }
    const model = body.model && body.model.length > 0 ? body.model : config.upstreamModel;
    const promptHash = hash(JSON.stringify(body.messages));
    try {
      const result = await queue.push(() =>
        upstream.chatCompletion({
          model,
          messages: body.messages as ChatMessage[],
          temperature: body.temperature,
          max_tokens: body.max_tokens,
        }),
      );
      const latencyMs = Date.now() - startedAt;
      await ledger.append('chat.completion', {
        requestId,
        model: result.model,
        promptHash,
        completionHash: hash(result.content),
        latencyMs,
        status: 200,
      });
      metrics.incCounter('requests_total', { route: '/v1/chat/completions', status: '200' });
      metrics.incCounter('ledger_appends_total');
      metrics.observeDuration(latencyMs);
      sendJson(
        response,
        200,
        {
          id: result.id,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: result.model,
          choices: [{ index: 0, message: { role: 'assistant', content: result.content }, finish_reason: 'stop' }],
          usage: result.usage,
        },
        { 'x-request-id': requestId },
      );
    } catch (err) {
      if (err instanceof QueueOverflowError) {
        metrics.incCounter('requests_total', { route: '/v1/chat/completions', status: '429' });
        sendJson(response, 429, { error: { message: err.message, type: 'queue_full' } });
        return;
      }
      if (err instanceof JobTimeoutError) {
        metrics.incCounter('requests_total', { route: '/v1/chat/completions', status: '504' });
        sendJson(response, 504, { error: { message: err.message, type: 'timeout' } });
        return;
      }
      if (err instanceof UpstreamError) {
        metrics.incCounter('requests_total', { route: '/v1/chat/completions', status: '502' });
        metrics.incCounter('upstream_errors_total', { kind: 'completion' });
        sendJson(response, 502, { error: { message: err.message, type: 'upstream_error' } });
        return;
      }
      metrics.incCounter('requests_total', { route: '/v1/chat/completions', status: '500' });
      sendJson(response, 500, { error: { message: 'internal error', type: 'server_error' } });
    }
  }

  return createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    try {
      if (request.method === 'GET' && url.pathname === '/healthz') {
        sendJson(response, 200, { status: 'ok' });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/readyz') {
        const state = await readiness();
        sendJson(response, state.ready ? 200 : 503, state.ready ? { status: 'ready' } : { status: 'not_ready', reason: state.reason });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/metrics') {
        const body = metrics.render();
        response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
        response.end(body);
        return;
      }
      if (url.pathname.startsWith('/v1/') && !authorized(request)) {
        sendJson(response, 401, { error: { message: 'unauthorized', type: 'unauthorized' } });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/models') {
        const models = await upstream.listModels();
        sendJson(response, 200, { object: 'list', data: models.map((id) => ({ id, object: 'model' })) });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/v1/chat/completions') {
        await handleChat(request, response);
        return;
      }
      sendJson(response, 404, { error: { message: 'not found', type: 'not_found' } });
    } catch (err) {
      metrics.incCounter('requests_total', { route: url.pathname, status: '500' });
      const message = err instanceof Error ? err.message : 'internal error';
      sendJson(response, 500, { error: { message, type: 'server_error' } });
    }
  });
}
