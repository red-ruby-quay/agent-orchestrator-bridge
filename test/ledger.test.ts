import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FactLedger, canonicalJson, verifyLedgerFile } from '../src/ledger.ts';

const KEY = 'test-key-that-is-long-enough';

async function tempLedger(): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-ledger-'));
  return { dir, path: join(dir, 'ledger.jsonl') };
}

test('append writes a verifiable hash chain', async () => {
  const { path } = await tempLedger();
  const ledger = new FactLedger(path, KEY);
  await ledger.open();
  await ledger.append('test', { value: 1 });
  await ledger.append('test', { value: 2 });
  await ledger.close();

  const report = await verifyLedgerFile(path, KEY);
  assert.equal(report.ok, true);
  assert.equal(report.count, 2);
});

test('chain continues across reopen', async () => {
  const { path } = await tempLedger();
  const first = new FactLedger(path, KEY);
  await first.open();
  await first.append('test', { value: 1 });
  await first.close();

  const second = new FactLedger(path, KEY);
  await second.open();
  assert.equal(second.size, 1);
  await second.append('test', { value: 2 });
  await second.close();

  const report = await verifyLedgerFile(path, KEY);
  assert.equal(report.count, 2);
});

test('tampered payload is detected', async () => {
  const { path } = await tempLedger();
  const ledger = new FactLedger(path, KEY);
  await ledger.open();
  await ledger.append('test', { value: 1 });
  await ledger.close();

  const raw = await readFile(path, 'utf8');
  await writeFile(path, raw.replace('"value":1', '"value":9'));

  const report = await verifyLedgerFile(path, KEY);
  assert.equal(report.ok, false);
  assert.match(report.error ?? '', /HMAC/);
});

test('open refuses a corrupted ledger', async () => {
  const { path } = await tempLedger();
  const ledger = new FactLedger(path, KEY);
  await ledger.open();
  await ledger.append('test', { value: 1 });
  await ledger.close();

  const raw = await readFile(path, 'utf8');
  await writeFile(path, raw.replace('"seq":1', '"seq":7'));

  const reopened = new FactLedger(path, KEY);
  await assert.rejects(() => reopened.open(), /failed verification/);
});

test('canonicalJson sorts keys deterministically', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
});
