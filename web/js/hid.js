/**
 * VaderGlow — dock transport: WebHID for the real hardware, FakeDock when the
 * bench runs in simulation mode. Both paths share one queue, so upload.js
 * and the bench never need to know which is behind the curtain:
 *
 *   send(cmd, payload, opts)   build the report, drain stale frames for
 *                              this cmd, write it, wait for the reply with
 *                              the matching command byte — or time out.
 *
 * Replies are matched on the command byte alone, the rule Flydigi's own
 * stack uses; reply checksums are logged, never enforced. Unsolicited frames
 * (the dock's ~1 Hz status report) surface as 'unsolicited' events instead
 * of resolving a request.
 *
 * Writes are serialized through one in-flight chain (this._chain), exactly
 * the way OpenFlydigi's charger.py runs every exchange under dock.claim():
 * three info queries sent in the same millisecond got two replies and the
 * third — the UID — was silently dropped at the dock's HID layer, while the
 * same query sent standalone answered in ~9 ms. The dock tolerates no
 * concurrent commands, so none are written here.
 *
 * Report-id variants (checklist item 1 — settled empirically on hardware):
 *   'B' (default)  bare data starting at the 5A A5 magic. This dock's HID
 *                  interface uses no report ids — Chrome's sendReport(0, …)
 *                  puts the data on the wire as-is — and every heartbeat
 *                  drew a reply in ~5 ms. Proven on a CD2, firmware 0.0.3.9.
 *   'A'            data opens with a literal 0x00 report-id byte, the
 *                  framing FlyGlow's HidDock.cpp writes. This dock ignores
 *                  every write in that form; kept for other docks/stacks.
 * The hex monitor shows exactly what went out, so a wrong guess reads as
 * silence or garbage instead of a mystery.
 */

import { VID, PID, buildPacket, parseReply } from './protocol.js';
import { FakeDock } from './fakeDock.js';

// ---- hex helpers ----------------------------------------------------------

/** Bytes -> "5A A5 01 14", the spelling the fixtures and monitor use. */
export function toHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
}

/**
 * Hex text -> bytes. Accepts "5A A5 01", "5a,a5,01" and one glued run
 * "5AA501"; anything else throws with the offending token named.
 */
export function parseHex(text) {
  const bytes = [];
  for (const token of String(text).trim().split(/[\s,]+/).filter(Boolean)) {
    if (/^[0-9a-fA-F]+$/.test(token) && token.length % 2 === 0 && token.length > 2) {
      for (let i = 0; i < token.length; i += 2) bytes.push(parseInt(token.slice(i, i + 2), 16));
    } else if (/^[0-9a-fA-F]{1,2}$/.test(token)) {
      bytes.push(parseInt(token, 16));
    } else {
      throw new Error(`"${token}" is not hexadecimal`);
    }
  }
  return Uint8Array.from(bytes);
}

// ---- the link -------------------------------------------------------------

const RX_QUEUE_MAX = 32; // unmatched replies kept for the next drain
const LOG_MAX = 400;     // hex-monitor ring buffer

export class DockLink {
  /**
   * @param {object} opts
   * @param {boolean} opts.fake    run against FakeDock instead of hardware
   * @param {'A'|'B'} opts.variant report-id framing (see file header)
   */
  constructor({ fake = false, variant = 'B' } = {}) {
    this.fake = fake;
    this.variant = variant;
    this.transport = null; // 'fake' | 'hid' once connected
    this.dock = null;      // FakeDock instance when fake
    this.device = null;    // HIDDevice when real
    this._waiters = [];    // [{cmd, resolve, reject, timer}], oldest first
    this._rxQueue = [];    // unmatched replies, newest last
    this._chain = Promise.resolve(); // one write in flight at a time, ever
    this._logEntries = [];
    this._listeners = {};
    this._onInput = null;
    this._onDisconnect = null;
  }

  // -- events ----------------------------------------------------------------

  on(event, fn) {
    (this._listeners[event] ||= new Set()).add(fn);
    return () => this._listeners[event]?.delete(fn);
  }

  emit(event, ...args) {
    for (const fn of this._listeners[event] || []) fn(...args);
  }

  // -- connection --------------------------------------------------------------

  /** Open the dock: FakeDock in simulation mode, else prompt for a device.
   *  Must run inside a user gesture for the real path (requestDevice). */
  async connect() {
    if (this.transport) return this;
    if (this.fake) {
      this.dock = new FakeDock();
      this.transport = 'fake';
      this.emit('open', this);
      return this;
    }
    if (!('hid' in navigator)) {
      throw new Error('WebHID is not available here — Chrome or Edge over https or localhost.');
    }
    const [device] = await navigator.hid.requestDevice({
      filters: [{ vendorId: VID, productId: PID }],
    });
    if (!device) throw new Error('No device selected — the picker was cancelled.');
    return this._adopt(device);
  }

  /**
   * Re-attach to a device already granted to this origin, without a gesture.
   * Returns null when nothing is remembered — the common case, since WebHID
   * grants do not survive a reload — and the caller then falls back to
   * connect() from a button click.
   */
  async connectSaved() {
    if (this.fake) return this.connect();
    if (!('hid' in navigator)) return null;
    const granted = await navigator.hid.getDevices();
    const device = granted.find((d) => d.vendorId === VID && d.productId === PID);
    return device ? this._adopt(device) : null;
  }

  async _adopt(device) {
    this.device = device;
    this.transport = 'hid';
    await device.open();
    this._onInput = (e) => {
      const { buffer, byteOffset, byteLength } = e.data;
      this._handleIncoming(new Uint8Array(buffer, byteOffset, byteLength));
    };
    this._onDisconnect = () => this._fail(new Error('The dock disconnected.'));
    device.addEventListener('inputreport', this._onInput);
    device.addEventListener('disconnect', this._onDisconnect);
    this.emit('open', this);
    return this;
  }

  close() {
    if (this.transport === 'hid' && this.device) {
      this.device.removeEventListener('inputreport', this._onInput);
      this.device.removeEventListener('disconnect', this._onDisconnect);
      this.device.close().catch(() => {});
    }
    const err = new Error('Link closed.');
    this._teardown(err);
    this.emit('close', err);
  }

  _fail(err) {
    this._teardown(err);
    this.emit('close', err);
  }

  _teardown(err) {
    for (const w of this._waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(err);
    }
    this.device = null;
    this.dock = null;
    this.transport = null;
  }

  // -- report-id variant ------------------------------------------------------

  /** 'A' prepends the 0x00 report-id byte; 'B' sends the bare 5A A5 frame. */
  setVariant(variant) {
    if (variant !== 'A' && variant !== 'B') throw new Error(`unknown variant ${variant}`);
    this.variant = variant;
  }

  // -- sending -----------------------------------------------------------------

  /**
   * Send one command and (by default) wait for its reply.
   *
   * The drain happens first: frames that arrived before this command went
   * out are stale for it — the dock's ~1 Hz status report is the usual
   * culprit — and are dropped rather than handed to the wrong request.
   *
   * @param {number} cmd command id
   * @param {Uint8Array|null} payload payload bytes
   * @param {object} opts
   *   size       pad the finished report to this length (32 for the upload
   *              start, 64 for packs); 0 leaves it short
   *   timeout    ms to wait for the reply (default 1000)
   *   waitReply  false for fire-and-forget writes
   *   note       shown beside the line in the hex monitor
   * @returns {Promise<{cmd,len,data,raw,ok}|null>} the parsed reply, or
   *          null when waitReply is false. Rejects with err.timeout on no
   *          reply — upload.js turns that into the 3×600 ms pack retry.
   */
  async send(cmd, payload = null, opts = {}) {
    const { size = 0, timeout = 1000, waitReply = true, note = '' } = opts;
    if (!this.transport) throw new Error('Not connected.');
    // Serialize everything the transport writes — including the manual
    // hex box — so no two reports ever reach the dock together. Each
    // task runs whether the previous one resolved or rejected; the
    // caller still sees its own outcome.
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const prev = this._chain;
    this._chain = gate;
    try {
      await prev;
    } catch { /* the previous task's failure is its caller's business */ }
    if (!this.transport) throw new Error('Link closed mid-upload.');
    try {
      this._drainFor(cmd);
      const report = buildPacket(cmd, payload, this.variant === 'A', size);
      const pending = waitReply ? this._await(cmd, timeout) : null;
      await this._write(report, note);
      return await pending;
    } finally {
      release();
    }
  }

  /** Write arbitrary bytes (the monitor's manual-send box). Replies surface
   *  as 'unsolicited' events and rx log lines; nothing waits for them. */
  async sendRaw(report, note = 'manual') {
    if (!this.transport) throw new Error('Not connected.');
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const prev = this._chain;
    this._chain = gate;
    try {
      await prev;
    } catch { /* the previous task's failure is its caller's business */ }
    if (!this.transport) throw new Error('Link closed.');
    try {
      await this._write(report, note);
    } finally {
      release();
    }
  }

  async _write(report, note = '') {
    this._log('tx', report, note);
    if (this.transport === 'fake') {
      // The fake answers synchronously; feed its replies through the same
      // matching path the WebHID events use, so both transports behave
      // identically from here up.
      for (const reply of this.dock.send(report)) this._handleIncoming(reply);
      return;
    }
    try {
      // Report id 0: the dock enumerates with none, and Chrome puts the
      // report data on the wire as-is. Variant A's leading 0x00 rides inside
      // the data and this dock ignores it — settled on hardware, see header.
      await this.device.sendReport(0, report);
    } catch (err) {
      this._fail(err);
      throw err;
    }
  }

  _await(cmd, timeout) {
    return new Promise((resolve, reject) => {
      const waiter = { cmd, resolve, reject, timer: 0 };
      waiter.timer = setTimeout(() => {
        const i = this._waiters.indexOf(waiter);
        if (i >= 0) this._waiters.splice(i, 1);
        const err = new Error(`No reply to cmd ${cmd} within ${timeout} ms.`);
        err.timeout = true;
        err.cmd = cmd;
        reject(err);
      }, timeout);
      this._waiters.push(waiter);
    });
  }

  /** One input report in: log it, match it to a waiter, or declare it
   *  unsolicited. Shared by the WebHID event path and the fake dock. */
  _handleIncoming(report) {
    const parsed = parseReply(report);
    this._log('rx', report,
      parsed ? `cmd ${parsed.cmd}${parsed.ok ? '' : ' — checksum mismatch'}` : 'not a reply');
    if (!parsed) return;
    const i = this._waiters.findIndex((w) => w.cmd === parsed.cmd);
    if (i >= 0) {
      const waiter = this._waiters.splice(i, 1)[0];
      clearTimeout(waiter.timer);
      waiter.resolve(parsed);
      return;
    }
    this._rxQueue.push(parsed);
    if (this._rxQueue.length > RX_QUEUE_MAX) this._rxQueue.shift();
    this.emit('unsolicited', parsed);
  }

  _drainFor(cmd) {
    this._rxQueue = this._rxQueue.filter((f) => f.cmd !== cmd);
  }

  // -- hex monitor ----------------------------------------------------------------

  _log(dir, report, note = '') {
    const entry = { t: Date.now(), dir, hex: toHex(report), note };
    this._logEntries.push(entry);
    if (this._logEntries.length > LOG_MAX) this._logEntries.shift();
    this.emit('log', entry);
  }

  /** Everything logged so far, oldest first — the monitor seeds from this. */
  get log() {
    return this._logEntries;
  }
}
