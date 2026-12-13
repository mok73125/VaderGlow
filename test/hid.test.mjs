/**
 * DockLink over the fake transport: the queueing, matching, timeout, drain
 * and variant machinery hid.js adds on top of protocol.js and fakeDock.js.
 * Run with `node --test`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DockLink, toHex, parseHex } from '../web/js/hid.js';
import { CMD, buildPacket, parseHeartbeat, parseUid } from '../web/js/protocol.js';

async function fakeLink() {
  const link = new DockLink({ fake: true });
  await link.connect();
  return link;
}

test('a heartbeat over the fake transport comes back parsed', async () => {
  const link = await fakeLink();
  const reply = await link.send(CMD.HEARTBEAT);
  assert.equal(reply.cmd, CMD.HEARTBEAT);
  assert.equal(reply.ok, true, 'the fake builds standard-position reply checksums');
  const hb = parseHeartbeat(reply.data);
  assert.equal(hb.firmware, '0.0.3.9');
  assert.equal(hb.chipType, 1);
});

test('the status report trailing a heartbeat surfaces as unsolicited', async () => {
  const link = await fakeLink();
  const seen = [];
  link.on('unsolicited', (p) => seen.push(p));
  await link.send(CMD.HEARTBEAT);
  const status = seen.find((p) => p.cmd === CMD.REPORT_STATUS);
  assert.ok(status, 'expected a cmd-239 unsolicited frame');
  assert.equal(status.ok, true);
});

test('a uid read comes back as the dock hex', async () => {
  const link = await fakeLink();
  const reply = await link.send(CMD.READ_UID);
  assert.equal(parseUid(reply.data), '1960f0f1f2cdab52efe7bc0658');
});

test('a command nobody answers times out and leaves no waiter behind', async () => {
  const link = await fakeLink();
  // cmd 22 is the dead-code single-frame write: the fake records it as
  // unanswered and stays silent, exactly like the real dock.
  await assert.rejects(
    link.send(CMD.WRITE_RGB_START, Uint8Array.from([1, 2, 3]), { timeout: 40 }),
    (err) => err.timeout === true && err.cmd === CMD.WRITE_RGB_START,
  );
  assert.equal(link._waiters.length, 0, 'the timed-out waiter must be cleaned up');
});

test('variant A writes a leading 00, variant B writes the bare frame', async () => {
  const link = await fakeLink();
  assert.equal(link.variant, 'B', 'the hardware-proven framing is the default');
  link.setVariant('A');
  await link.send(CMD.HEARTBEAT);
  const a = link.log.filter((e) => e.dir === 'tx').at(-1);
  assert.ok(a.hex.startsWith('00 5A A5'), `variant A tx was "${a.hex}"`);

  link.setVariant('B');
  const reply = await link.send(CMD.HEARTBEAT); // the fake accepts bare frames too
  assert.equal(reply.cmd, CMD.HEARTBEAT);
  const b = link.log.filter((e) => e.dir === 'tx').at(-1);
  assert.ok(b.hex.startsWith('5A A5'), `variant B tx was "${b.hex}"`);
});

test('waitReply false returns null but still writes and logs', async () => {
  const link = await fakeLink();
  const reply = await link.send(CMD.HEARTBEAT, null, { waitReply: false });
  assert.equal(reply, null);
  const tx = link.log.filter((e) => e.dir === 'tx');
  assert.equal(tx.length, 1);
  // The un-waited reply lands as unsolicited instead.
  const seen = [];
  link.on('unsolicited', (p) => seen.push(p.cmd));
  await link.send(CMD.READ_UID, null, { waitReply: false });
  // (the first send's replies were already delivered before we subscribed)
  assert.equal(link.log.filter((e) => e.dir === 'rx').length >= 1, true);
  assert.equal(seen.includes(CMD.READ_UID), true);
});

test('sendRaw writes arbitrary bytes and its reply arrives unsolicited', async () => {
  const link = await fakeLink();
  const seen = [];
  link.on('unsolicited', (p) => seen.push(p.cmd));
  await link.sendRaw(buildPacket(CMD.READ_UID));
  assert.ok(seen.includes(CMD.READ_UID));
  assert.ok(link.log.some((e) => e.note === 'manual'));
});

test('a send drains stale unsolicited frames for its own command', async () => {
  const link = await fakeLink();
  link._rxQueue.push({ cmd: CMD.HEARTBEAT, stale: true }); // a reply that
  // "arrived" before the next send is stale for it and must not be handed over
  await link.send(CMD.HEARTBEAT);
  assert.ok(!link._rxQueue.some((f) => f.stale), 'stale frame survived the drain');
});

test('concurrent sends are serialized: the second write waits for the first reply', async () => {
  const link = await fakeLink();
  const order = [];
  // Make the transport sluggish, like a real dock: the first write takes
  // 40 ms to reach the wire. Without the chain, the second send issued in
  // the same tick would already be writing by then.
  link._write = async (report, note) => {
    order.push(note || 'write');
    await new Promise((r) => setTimeout(r, 40));
    return Promise.resolve();
  };
  const aPromise = link.send(CMD.HEARTBEAT, null, { note: 'one', timeout: 80 });
  const bPromise = link.send(CMD.READ_UID, null, { note: 'two', timeout: 80 });
  await new Promise((r) => setTimeout(r, 10)); // mid-first-write
  assert.deepEqual(order, ['one'], 'the second write must not start before the first finishes');
  const [a, b] = await Promise.allSettled([aPromise, bPromise]);
  // Our stand-in _write never delivers replies, so both sends time out —
  // expected here. The ordering above is the assertion that matters.
  assert.deepEqual(order, ['one', 'two'], 'both writes must eventually run, in order');
  assert.equal(a.status, 'rejected');
  assert.equal(b.status, 'rejected');
  assert.equal(a.reason.timeout, true);
  assert.equal(b.reason.timeout, true);
});

test('a failed task does not jam the chain — later sends still run', async () => {
  const link = await fakeLink();
  const failing = link.send(CMD.WRITE_RGB_START, Uint8Array.from([1]), { timeout: 30 });
  // Queue a healthy send behind the failing one before it even times out.
  const healthy = link.send(CMD.HEARTBEAT, null, { note: 'after failure' });
  await assert.rejects(failing, (err) => err.timeout === true);
  const reply = await healthy;
  assert.equal(reply.cmd, CMD.HEARTBEAT);
});

test('toHex and parseHex round-trip, including glued runs', () => {
  assert.equal(toHex(Uint8Array.from([0x5a, 0xa5, 0x01])), '5A A5 01');
  assert.deepEqual([...parseHex('5AA501')], [0x5a, 0xa5, 0x01]);
  assert.deepEqual([...parseHex('5a, a5 01')], [0x5a, 0xa5, 0x01]);
  assert.throws(() => parseHex('5G'), /not hexadecimal/);
});
