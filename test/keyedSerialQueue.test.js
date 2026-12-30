import assert from 'node:assert/strict';
import test from 'node:test';
import { createKeyedSerialQueue } from '../src/utils/keyedSerialQueue.js';

test('serializes work for each key and continues after a rejected task', async () => {
  const enqueue = createKeyedSerialQueue();
  const order = [];
  const failure = new Error('send failed');

  const rejected = enqueue('chat', async () => {
    order.push('first');
    throw failure;
  });
  const next = enqueue('chat', async () => {
    order.push('second');
    return 'sent';
  });
  const other = enqueue('other-chat', async () => {
    order.push('other');
  });

  await assert.rejects(rejected, failure);
  assert.equal(await next, 'sent');
  await other;
  assert.deepEqual(order, ['first', 'other', 'second']);
});
