export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export type Config = {
  host: string;
  port: number;
  ledgerPath: string;
  ledgerKey: string;
  upstreamBaseUrl: string;
  upstreamApiKey: string | null;
  upstreamModel: string;
  requestTimeoutMs: number;
  maxQueueDepth: number;
  adapterToken: string | null;
};

function positiveInt(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new ConfigError(`${name} must be a positive integer`);
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const ledgerKey = env.LEDGER_HMAC_KEY ?? '';
  if (ledgerKey.length < 16) {
    throw new ConfigError(
      'LEDGER_HMAC_KEY must be set to at least 16 characters; refusing to start without a verifiable ledger key',
    );
  }
  return {
    host: env.HOST ?? '0.0.0.0',
    port: positiveInt('PORT', env.PORT, 8080),
    ledgerPath: env.LEDGER_PATH ?? './data/ledger.jsonl',
    ledgerKey,
    upstreamBaseUrl: (env.UPSTREAM_BASE_URL ?? 'http://127.0.0.1:8081').replace(/\/+$/, ''),
    upstreamApiKey: env.UPSTREAM_API_KEY ?? null,
    upstreamModel: env.UPSTREAM_MODEL ?? 'mock-1',
    requestTimeoutMs: positiveInt('REQUEST_TIMEOUT_MS', env.REQUEST_TIMEOUT_MS, 30000),
    maxQueueDepth: positiveInt('MAX_QUEUE_DEPTH', env.MAX_QUEUE_DEPTH, 64),
    adapterToken: env.ADAPTER_TOKEN ?? null,
  };
}
