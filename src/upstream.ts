export class UpstreamError extends Error {
  readonly status: number;

  constructor(message: string, status = 0) {
    super(message);
    this.name = 'UpstreamError';
    this.status = status;
  }
}

export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

export type CompletionRequest = {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  max_tokens?: number;
};

export type CompletionResult = {
  id: string;
  model: string;
  content: string;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
};

export class UpstreamClient {
  private readonly baseUrl: string;
  private readonly apiKey: string | null;
  private readonly timeoutMs: number;

  constructor(baseUrl: string, apiKey: string | null, timeoutMs: number) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
  }

  async chatCompletion(request: CompletionRequest): Promise<CompletionResult> {
    const response = await this.request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ ...request, stream: false }),
    });
    const body = (await response.json()) as {
      id?: string;
      model?: string;
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== 'string') {
      throw new UpstreamError('upstream response did not contain a completion');
    }
    return {
      id: body.id ?? `chatcmpl-${Date.now()}`,
      model: body.model ?? request.model,
      content,
      usage: {
        prompt_tokens: body.usage?.prompt_tokens ?? 0,
        completion_tokens: body.usage?.completion_tokens ?? 0,
        total_tokens: body.usage?.total_tokens ?? 0,
      },
    };
  }

  async listModels(): Promise<string[]> {
    const response = await this.request('/v1/models', { method: 'GET' });
    const body = (await response.json()) as { data?: { id?: string }[] };
    return (body.data ?? []).map((item) => item.id ?? '').filter((id) => id.length > 0);
  }

  private async request(path: string, init: { method: string; body?: string }): Promise<Response> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (init.body) headers['content-type'] = 'application/json';
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method: init.method,
        headers,
        body: init.body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new UpstreamError(`upstream request failed: ${(err as Error).message}`);
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new UpstreamError(`upstream returned ${response.status}: ${detail.slice(0, 200)}`, response.status);
    }
    return response;
  }
}
