import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';

export type Fact = {
  seq: number;
  ts: string;
  type: string;
  payload: Record<string, unknown>;
  prev: string;
  mac: string;
};

export class LedgerIntegrityError extends Error {}

const GENESIS = '0'.repeat(64);

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(',')}}`;
}

function macFor(
  key: string,
  seq: number,
  ts: string,
  type: string,
  payload: Record<string, unknown>,
  prev: string,
): string {
  const body = `${seq}|${ts}|${type}|${canonicalJson(payload)}|${prev}`;
  return createHmac('sha256', key).update(body).digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

export type VerifyReport = { ok: boolean; count: number; error?: string; torn?: boolean };

function splitRecords(raw: string): { lines: string[]; torn: boolean } {
  const complete = raw.endsWith('\n') ? raw : raw.slice(0, raw.lastIndexOf('\n') + 1);
  const torn = !raw.endsWith('\n') && raw.length > 0;
  return { lines: complete.split('\n').filter((line) => line.trim().length > 0), torn };
}

export async function verifyLedgerFile(path: string, key: string): Promise<VerifyReport> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, count: 0 };
    throw err;
  }
  const { lines, torn } = splitRecords(raw);
  let prev = GENESIS;
  for (let index = 0; index < lines.length; index += 1) {
    let fact: Fact;
    try {
      fact = JSON.parse(lines[index]) as Fact;
    } catch {
      return { ok: false, count: index, error: `line ${index + 1} is not valid JSON` };
    }
    if (fact.seq !== index + 1) {
      return { ok: false, count: index, error: `line ${index + 1} has seq ${fact.seq}` };
    }
    if (fact.prev !== prev) {
      return { ok: false, count: index, error: `line ${index + 1} breaks the chain` };
    }
    const expected = macFor(key, fact.seq, fact.ts, fact.type, fact.payload, fact.prev);
    if (!safeEqualHex(expected, fact.mac)) {
      return { ok: false, count: index, error: `line ${index + 1} failed HMAC verification` };
    }
    prev = fact.mac;
  }
  return { ok: true, count: lines.length, torn };
}

export class FactLedger {
  private readonly path: string;
  private readonly key: string;
  private handle: FileHandle | null = null;
  private count = 0;
  private lastMac = GENESIS;
  private verified = false;

  constructor(path: string, key: string) {
    this.path = path;
    this.key = key;
  }

  get size(): number {
    return this.count;
  }

  get isVerified(): boolean {
    return this.verified;
  }

  async open(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const report = await verifyLedgerFile(this.path, this.key);
    if (!report.ok) {
      this.verified = false;
      throw new LedgerIntegrityError(`ledger at ${this.path} failed verification: ${report.error}`);
    }
    const raw = await readFile(this.path, 'utf8').catch(() => '');
    if (report.torn) {
      const complete = raw.slice(0, raw.lastIndexOf('\n') + 1);
      await writeFile(this.path, complete);
    }
    const lines = raw
      .slice(0, raw.lastIndexOf('\n') + 1)
      .split('\n')
      .filter((line) => line.trim().length > 0);
    const last = lines.length > 0 ? (JSON.parse(lines[lines.length - 1]) as Fact) : null;
    this.count = report.count;
    this.lastMac = last ? last.mac : GENESIS;
    this.handle = await open(this.path, 'a');
    this.verified = true;
  }

  async append(type: string, payload: Record<string, unknown>): Promise<Fact> {
    if (!this.handle) throw new Error('ledger is not open');
    const seq = this.count + 1;
    const ts = new Date().toISOString();
    const mac = macFor(this.key, seq, ts, type, payload, this.lastMac);
    const fact: Fact = { seq, ts, type, payload, prev: this.lastMac, mac };
    await this.handle.write(`${JSON.stringify(fact)}\n`);
    await this.handle.sync();
    this.count = seq;
    this.lastMac = mac;
    return fact;
  }

  async verify(): Promise<VerifyReport> {
    const report = await verifyLedgerFile(this.path, this.key);
    this.verified = report.ok;
    return report;
  }

  async close(): Promise<void> {
    if (this.handle) {
      await this.handle.close();
      this.handle = null;
    }
    this.verified = false;
  }
}
