import assert from 'node:assert/strict';
import test from 'node:test';
import { cacheLidMapping, resolveIsOwner } from '../src/utils/message.js';

test('learns an owner LID only from a matching phone-number mapping', () => {
  const state = {};
  const cached = cacheLidMapping(
    state,
    '15550000001:2@s.whatsapp.net',
    '19990000001:9@lid',
    ['15550000001']
  );

  assert.equal(cached, true);
  assert.equal(state.ownerLid, '19990000001');
  assert.equal(state.lidCache['19990000001'], '15550000001');
  assert.equal(state.lidCache['15550000001'], '19990000001');
  assert.equal(resolveIsOwner({
    fromMe: false,
    senderNumber: state.lidCache['19990000001'],
    senderJid: '19990000001@lid',
    OWNER: '15550000001',
    OWNER_LID: state.ownerLid,
    lidCache: state.lidCache,
  }), true);
});

test('does not mark an unrelated LID as the owner', () => {
  const state = {};
  cacheLidMapping(
    state,
    '15550000002@s.whatsapp.net',
    '19990000002@lid',
    ['15550000001']
  );

  assert.equal(state.ownerLid, undefined);
  assert.equal(resolveIsOwner({
    fromMe: false,
    senderNumber: '15550000002',
    senderJid: '19990000002@lid',
    OWNER: '15550000001',
    OWNER_LID: state.ownerLid,
    lidCache: state.lidCache,
  }), false);
});
