import { loadConfig } from './config.ts';
import { FactLedger } from './ledger.ts';
import { Metrics } from './metrics.ts';
import { SerialQueue } from './queue.ts';
import { createApp } from './server.ts';
import { UpstreamClient } from './upstream.ts';

const config = loadConfig();
const ledger = new FactLedger(config.ledgerPath, config.ledgerKey);
await ledger.open();

const metrics = new Metrics();
const queue = new SerialQueue(config.maxQueueDepth, config.requestTimeoutMs);
queue.onDepthChange = (depth) => metrics.setGauge('queue_depth', depth);

const upstream = new UpstreamClient(config.upstreamBaseUrl, config.upstreamApiKey, config.requestTimeoutMs);
const server = createApp({ config, ledger, upstream, queue, metrics });

server.listen(config.port, config.host, () => {
  console.log(`bridge listening on ${config.host}:${config.port}`);
  console.log(`ledger ${config.ledgerPath} (${ledger.size} facts)`);
  console.log(`upstream ${config.upstreamBaseUrl}`);
});

async function shutdown(signal: string): Promise<void> {
  console.log(`received ${signal}, shutting down`);
  server.close();
  await ledger.close();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
