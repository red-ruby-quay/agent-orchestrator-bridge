import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JobTimeoutError, QueueOverflowError, SerialQueue } from '../src/queue.ts';

test('jobs run in FIFO order with a single slot', async () => {
  const queue = new SerialQueue(4, 2000);
  const order: number[] = [];
  let concurrent = 0;
  let peak = 0;
  const jobs = [0, 1, 2, 3].map((index) =>
    queue.push(async () => {
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      await new Promise((resolve) => setTimeout(resolve, 20 - index * 2));
      order.push(index);
      concurrent -= 1;
    }),
  );
  await Promise.all(jobs);
  assert.deepEqual(order, [0, 1, 2, 3]);
  assert.equal(peak, 1);
});

test('queue rejects immediately when full', async () => {
  const queue = new SerialQueue(1, 2000);
  const slow = queue.push(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
  await assert.rejects(() => queue.push(async () => undefined), QueueOverflowError);
  await slow;
});

test('job timeout rejects with JobTimeoutError', async () => {
  const queue = new SerialQueue(2, 30);
  await assert.rejects(() => queue.push(() => new Promise<void>((resolve) => setTimeout(resolve, 200))), JobTimeoutError);
});

test('a failed job does not block the next one', async () => {
  const queue = new SerialQueue(2, 500);
  await assert.rejects(() => queue.push(async () => Promise.reject(new Error('boom'))), /boom/);
  const value = await queue.push(async () => 42);
  assert.equal(value, 42);
});

test('depth reports queued and running jobs', async () => {
  const queue = new SerialQueue(4, 1000);
  const seen: number[] = [];
  queue.onDepthChange = (depth) => seen.push(depth);
  await Promise.all([
    queue.push(() => new Promise<void>((resolve) => setTimeout(resolve, 20))),
    queue.push(() => new Promise<void>((resolve) => setTimeout(resolve, 10))),
  ]);
  assert.equal(queue.depth, 0);
  assert.ok(seen.includes(2));
});
