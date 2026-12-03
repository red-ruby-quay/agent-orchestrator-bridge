# agent-orchestrator-bridge

An OpenAI-compatible HTTP bridge for agent orchestrators. It serializes inference calls, records every completed exchange in an append-only, HMAC-chained fact ledger, and refuses to report readiness when that ledger cannot be verified.

The public interface is `POST /v1/chat/completions`, so an orchestrator that already speaks the OpenAI API can point at this bridge without changing its client. The upstream side is any OpenAI-compatible endpoint: a local model server, a hosted gateway, or the bundled mock.

## What it demonstrates

- **Single-flight FIFO queue.** One inference call runs at a time; the rest wait in order. Overload is rejected with `429`, not silently queued forever.
- **HMAC fact ledger.** Every completed exchange appends one record: sequence number, timestamp, request hash, completion hash, latency, and an HMAC over the previous record's MAC. Startup and every `/readyz` probe re-verify the chain.
- **Fail-closed readiness.** If the chain breaks, `/readyz` returns `503` and completions stop instead of writing unaccounted facts.
- **Crash recovery.** A `SIGKILL` mid-flight loses the in-flight request but never corrupts the ledger; a torn trailing record is truncated on the next start.
- **Prometheus metrics.** Request counters, queue depth, and a duration histogram in plain text on `/metrics`.

## Architecture

```text
orchestrator ──POST /v1/chat/completions──> bridge ──serialized──> upstream (OpenAI-compatible)
                                              │
                                              ├── fact ledger (JSONL + HMAC chain)
                                              ├── /readyz  (ledger verify + upstream probe)
                                              └── /metrics (Prometheus text)
```

## Quick start (Podman)

```bash
cp .env.example .env
# put any random string of 16+ characters in LEDGER_HMAC_KEY
podman compose -f compose.yaml up --build
curl -s localhost:8080/readyz
curl -s localhost:8080/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"mock-1","messages":[{"role":"user","content":"hello"}]}'
```

The bundled `mock-upstream` container answers with `echo:hello`, so the demo runs fully offline. Point `UPSTREAM_BASE_URL` at a real model server to use it for work.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/healthz` | Liveness; does not touch the ledger |
| GET | `/readyz` | Ledger verification + upstream probe; `503` when not ready |
| GET | `/metrics` | Prometheus text exposition |
| GET | `/v1/models` | Upstream model list |
| POST | `/v1/chat/completions` | Non-streaming completion, serialized and recorded |

## Configuration

| Variable | Default | Notes |
| --- | --- | --- |
| `LEDGER_HMAC_KEY` | required | Minimum 16 characters; the process refuses to start without it |
| `LEDGER_PATH` | `./data/ledger.jsonl` | Stored on a volume in Compose |
| `UPSTREAM_BASE_URL` | `http://127.0.0.1:8081` | Any OpenAI-compatible base URL |
| `UPSTREAM_API_KEY` | unset | Sent as `Authorization: Bearer` when set |
| `UPSTREAM_MODEL` | `mock-1` | Default model when the request omits one |
| `MAX_QUEUE_DEPTH` | `64` | Queued + running jobs before `429` |
| `REQUEST_TIMEOUT_MS` | `30000` | Per-job timeout, also the upstream timeout |
| `ADAPTER_TOKEN` | unset | When set, `/v1/*` requires a matching bearer token |

## Tests

```bash
npm ci
npm run typecheck
npm test
```

The suite covers chain verification and tamper detection, FIFO ordering and overflow, readiness gating, auth, metrics, and two crash scenarios: `SIGKILL` mid-request and recovery from a torn trailing record.

## Boundaries

- **Non-streaming only.** Streaming (`stream: true`) is rejected/forwarded as a normal completion; a streaming path is future work.
- **One upstream.** No routing, retries, or failover across providers.
- **Integrity, not prevention.** The HMAC chain detects edits made without the key; it does not stop someone with full host access from rewriting the whole file with a stolen key.
- **In-memory queue.** A crash drops queued work; only completed facts are durable.

## License

MIT. See [LICENSE](LICENSE). This is an independent implementation; it contains no code from any AGPL project it may be used alongside.

## Author

Rihan Yosral — QA Automation Engineer · <https://github.com/red-ruby-quay>
