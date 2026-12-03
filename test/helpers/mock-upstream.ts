import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { once } from 'node:events';

export type MockUpstream = {
  url: string;
  close: () => Promise<void>;
  setDelay: (ms: number) => void;
  setFailStatus: (status: number | null) => void;
  requests: number;
};

export async function startMockUpstream(): Promise<MockUpstream> {
  let delayMs = 0;
  let failStatus: number | null = null;
  const state = { requests: 0 };

  const server: Server = createServer(async (request, response) => {
    state.requests += 1;
    if (request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-1', object: 'model' }] }));
      return;
    }
    if (request.url === '/v1/chat/completions' && request.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model?: string;
        messages?: { content?: string }[];
      };
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (failStatus !== null) {
        response.writeHead(failStatus, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'mock upstream failure' } }));
        return;
      }
      const last = body.messages?.[body.messages.length - 1]?.content ?? '';
      const content = `echo:${last}`;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          model: body.model ?? 'mock-1',
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }),
      );
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'not found' } }));
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('mock upstream failed to bind');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.close();
      await once(server, 'close').catch(() => undefined);
    },
    setDelay: (ms: number) => {
      delayMs = ms;
    },
    setFailStatus: (status: number | null) => {
      failStatus = status;
    },
    get requests() {
      return state.requests;
    },
  };
}
