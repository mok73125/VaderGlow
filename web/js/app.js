/**
 * VaderGlow — test bench wiring.
 *
 * Connects a DockLink (real WebHID or FakeDock), previews the LED wedge,
 * sends the reference patterns and imported .flyglow presets to the dock,
 * and mirrors every byte through the hex monitor. This is the page the
 * hardware checklist runs against; the full editor comes later.
 */

import { DockLink, toHex, parseHex } from './hid.js';
import {
  CMD, LED_COUNT, buildPacket, singleFrameBlob,
  parseHeartbeat, parseUid, parseNickname, parseStatus, parseLedConfig,
} from './protocol.js';
import { createPreview } from './preview.js';
import { REFERENCE_PATTERNS, patternConfig, presetToConfig } from './effects.js';
import { configToBlob, uploadBlob, writeRgbFrame } from './upload.js';
import { LiveState } from './liveState.js';

const $ = (id) => document.getElementById(id);

const els = {
  transport: $('transport'), variant: $('variant'), connect: $('connect'),
  connState: $('conn-state'), dockInfo: $('dock-info'),
  firmware: $('info-firmware'), uid: $('info-uid'), nickname: $('info-nickname'),
  pad: $('info-pad'), battery: $('info-battery'),
  play: $('play'), stop: $('stop'), previewState: $('preview-state'),
  sendGamma: $('send-gamma'), sendCurve: $('send-curve'), sendCycle: $('send-cycle'),
  sendStress: $('send-stress'), sendLive: $('send-live'),
  importFile: $('import'), sendConfig: $('send-config'),
  progress: $('progress'), sendState: $('send-state'),
  manualCmd: $('manual-cmd'), manualPayload: $('manual-payload'),
  manualWait: $('manual-wait'), manualSend: $('manual-send'),
  copyLast: $('copy-last'), clearLog: $('clear-log'), log: $('log'),
  liveState: $('live-state'), liveDetail: $('live-detail'), readConfig: $('read-config'),
};

let link = null;        // DockLink while connected
let lastConfig = null;  // {label, cfg} — what "Send current config" ships
let heartbeatTimer = 0;
let pollTimer = 0;

const live = new LiveState(); // what the dock is showing, per liveState.js

// ---- preview ----------------------------------------------------------------

const preview = createPreview($('preview-holder'));
preview.setColors(new Array(LED_COUNT).fill('#000000'));

/** A 486-byte frame -> 162 [r, g, b] triples, the preview's spelling. */
function frameToColors(frame) {
  const colors = [];
  for (let i = 0; i + 2 < frame.length; i += 3) {
    colors.push([frame[i], frame[i + 1], frame[i + 2]]);
  }
  return colors;
}

// ---- hex monitor --------------------------------------------------------------

function fmtTime(t) {
  const d = new Date(t);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

function logLine(entry) {
  const line = document.createElement('div');
  line.className = entry.dir;
  line.textContent =
    `${fmtTime(entry.t)} ${entry.dir.toUpperCase()}  ${entry.hex}` +
    (entry.note ? `   (${entry.note})` : '');
  line.title = 'Click to copy this frame';
  line.addEventListener('click', () => copyText(entry.hex, line));
  els.log.appendChild(line);
  while (els.log.childNodes.length > 400) els.log.firstChild.remove();
  els.log.scrollTop = els.log.scrollHeight;
}

async function copyText(text, flashEl) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // The clipboard API wants a secure context; fall back to the old way.
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  if (flashEl) {
    flashEl.classList.add('copied');
    setTimeout(() => flashEl.classList.remove('copied'), 400);
  }
}

// ---- status lines ---------------------------------------------------------------

function setState(el, text, cls) {
  el.textContent = text;
  el.className = `state${cls ? ' ' + cls : ''}`;
}

const setConnState = (text, cls) => setState(els.connState, text, cls);
const setSendState = (text, cls) => setState(els.sendState, text, cls);

// ---- connection -----------------------------------------------------------------

async function connect() {
  const fake = els.transport.value === 'fake';
  link = new DockLink({ fake, variant: els.variant.value });
  link.on('log', logLine);
  link.on('unsolicited', onUnsolicited);
  link.on('close', onClosed);
  try {
    await link.connect();
  } catch (err) {
    link = null;
    setConnState(err.message, 'err');
    return;
  }
  els.connect.textContent = 'Disconnect';
  setConnState(fake ? 'Connected to the fake dock.' : 'Connected to the dock.', 'ok');
  els.dockInfo.hidden = false;
  els.readConfig.disabled = false;
  live.reset();
  startHeartbeat();
  startPolling();
  renderLive();
  refreshInfo();
}

function disconnect() {
  stopHeartbeat();
  if (link) link.close(); // 'close' event does the rest
}

function onClosed(err) {
  stopHeartbeat();
  stopPolling();
  live.invalidate();
  renderLive();
  link = null;
  els.connect.textContent = 'Connect';
  els.dockInfo.hidden = true;
  els.sendConfig.disabled = true;
  els.readConfig.disabled = true;
  if (err && err.message === 'Link closed.') {
    setConnState('Disconnected.', '');
  } else {
    setConnState(err ? err.message : 'The link closed.', 'err');
  }
}

els.connect.addEventListener('click', () => {
  if (link) {
    disconnect();
  } else {
    connect();
  }
});

els.transport.addEventListener('change', () => {
  if (link) disconnect();
});

els.variant.addEventListener('change', () => {
  if (link) link.setVariant(els.variant.value);
});

// ---- keep-alive -------------------------------------------------------------------

/**
 * The dock likes to be kept alive; ~2 s matches FlyGlow's cadence. Stale
 * replies are harmless — hid.js drains per command — and the timer pauses
 * for the duration of an upload, which never interleaves heartbeats.
 */
function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(async () => {
    if (!link) return;
    try {
      await link.send(CMD.HEARTBEAT, null, { note: 'heartbeat' });
    } catch {
      // Timeout or disconnect — 'close' handles the teardown.
    }
  }, 2000);
}

function stopHeartbeat() {
  clearInterval(heartbeatTimer);
  heartbeatTimer = 0;
}

// ---- live state ------------------------------------------------------------------

/**
 * Poll the dock's stored config (cmd 20) every 3 s while connected and keep
 * the panel current. Polling pauses for the duration of an upload, exactly
 * like the heartbeat — the dock tolerates no concurrent commands, and the
 * upload's own read-back is the freshest config there is anyway.
 */
function startPolling() {
  stopPolling();
  pollTimer = setInterval(pollConfig, 3000);
}

function stopPolling() {
  clearInterval(pollTimer);
  pollTimer = 0;
}

async function pollConfig() {
  if (!link) return;
  try {
    const r = await link.send(CMD.READ_LED, null, { note: 'read led' });
    if (r) live.poll(parseLedConfig(r.data));
  } catch {
    // Busy dock or teardown — the 'close' event handles the rest.
  }
  renderLive();
}

function renderLive() {
  const s = live.snapshot();
  const cls = s.kind === 'known' ? 'ok'
    : (s.kind === 'changed' || s.kind === 'disconnected') ? 'err' : '';
  setState(els.liveState, s.text, cls);
  els.liveDetail.textContent = s.detail || '';
}

// ---- dock info ---------------------------------------------------------------------

/**
 * Refresh the info panel, one exchange at a time. Three queries sent in
 * the same millisecond got replies for two of them and the third was
 * silently dropped by the dock; charger.py paces identically (its
 * read_info/read_uid/read_nickname each go through a single sequential
 * _ask). Each query still carries its own catch so one failure — a
 * timeout on a busy dock, say — doesn't take the other two down with it.
 */
async function refreshInfo() {
  if (!link) return;
  try {
    const r = await link.send(CMD.HEARTBEAT, null, { note: 'heartbeat' });
    if (r) els.firmware.textContent = parseHeartbeat(r.data).firmware || 'not reported';
  } catch { /* leave the field as-is */ }
  try {
    const r = await link.send(CMD.READ_UID, null, { note: 'read uid' });
    if (r) els.uid.textContent = parseUid(r.data);
  } catch { /* leave the field as-is */ }
  try {
    const r = await link.send(CMD.READ_NICKNAME, null, { note: 'read nickname' });
    if (r) els.nickname.textContent = parseNickname(r.data, r.len) || 'unset';
  } catch { /* leave the field as-is */ }
}

function onUnsolicited(reply) {
  if (reply.cmd !== CMD.REPORT_STATUS) return;
  const st = parseStatus(reply.data);
  els.pad.textContent = st.docked ? 'docked' : 'not docked';
  els.battery.textContent = st.battery === 6 ? 'charging' : `${st.battery} / 5`;
}

// ---- showing a config ---------------------------------------------------------------

/**
 * Preview a config and make it the "Send current config" candidate.
 * Playback ticks at the dock's own frame time, so the preview shows what
 * the hardware will do.
 */
function showConfig(label, cfg) {
  lastConfig = { label, cfg };
  preview.play(cfg.frames.map(frameToColors), cfg.period);
  const seconds = (cfg.period * 20) / 1000;
  els.previewState.textContent =
    `${label} — ${cfg.frameCount} frame${cfg.frameCount > 1 ? 's' : ''}, ` +
    `period ${cfg.period} (${seconds} s), brightness ${cfg.brightness}%`;
  els.sendConfig.disabled = !link;
  els.play.disabled = false;
  els.stop.disabled = false;
}

els.play.addEventListener('click', () => {
  if (lastConfig) showConfig(lastConfig.label, lastConfig.cfg);
});

els.stop.addEventListener('click', () => preview.stop());

// ---- patterns and import -----------------------------------------------------------

for (const [btn, pattern] of [
  [els.sendGamma, REFERENCE_PATTERNS.find((p) => p.id === 'gamma')],
  [els.sendCurve, REFERENCE_PATTERNS.find((p) => p.id === 'curve')],
  [els.sendCycle, REFERENCE_PATTERNS.find((p) => p.id === 'cycle')],
  [els.sendStress, REFERENCE_PATTERNS.find((p) => p.id === 'stress')],
]) {
  btn.textContent = pattern.label;
  btn.addEventListener('click', () => {
    showConfig(pattern.label, patternConfig(pattern));
    setSendState(`"${pattern.label}" loaded — previewing, not sent.`);
  });
}

els.importFile.addEventListener('change', async () => {
  const file = els.importFile.files[0];
  els.importFile.value = ''; // re-picking the same file must fire change again
  if (!file) return;
  try {
    const doc = JSON.parse(await file.text());
    showConfig(file.name, presetToConfig(doc));
    setSendState(`Imported "${file.name}" — previewing, not sent.`);
  } catch (err) {
    setSendState(err.message, 'err');
  }
});

// ---- upload ---------------------------------------------------------------------------

async function sendCurrent() {
  if (!link || !lastConfig) return;
  const { label, cfg } = lastConfig;
  for (const btn of [els.sendGamma, els.sendCurve, els.sendCycle, els.sendStress, els.importFile, els.sendConfig]) {
    btn.disabled = true;
  }
  stopHeartbeat(); // uploads never interleave heartbeats
  stopPolling();   // ...and neither does the config poll
  els.readConfig.disabled = true;
  els.progress.hidden = false;
  els.progress.value = 0;
  setSendState(`Sending "${label}"…`);
  try {
    const blob = configToBlob(cfg);
    await uploadBlob(link, blob, {
      onProgress: (fraction) => { els.progress.value = fraction; },
    });
    els.progress.value = 1;
    // Playback starts the moment the last pack lands, so that is the
    // estimate's zero point.
    live.recordUpload({ label, blob, startedAt: Date.now() });
    setSendState(`"${label}" sent — ${cfg.frameCount} frame(s), ${blob.length} bytes.`, 'ok');
    // Read back what the dock says it stored (cmd 20) — a free verification,
    // and the live panel's first measured config.
    try {
      const r = await link.send(CMD.READ_LED, null, { note: 'read led' });
      if (r) {
        const led = parseLedConfig(r.data);
        live.poll(led);
        setSendState(
          `Sent. Dock reports: mode ${led.mode}, period ${led.period}, ` +
          `brightness ${led.brightness}%.`, 'ok');
      }
    } catch {
      // The read-back is a bonus, not a requirement.
    }
    renderLive();
  } catch (err) {
    setSendState(err.message, 'err');
  } finally {
    els.progress.hidden = true;
    for (const btn of [els.sendGamma, els.sendCurve, els.sendCycle, els.sendStress, els.importFile]) btn.disabled = false;
    els.sendConfig.disabled = !link;
    els.readConfig.disabled = !link;
    startHeartbeat();
    startPolling();
  }
}

els.sendConfig.addEventListener('click', sendCurrent);

els.readConfig.addEventListener('click', async () => {
  if (!link) return;
  els.readConfig.disabled = true;
  try {
    const r = await link.send(CMD.READ_LED, null, { note: 'read led' });
    if (r) live.poll(parseLedConfig(r.data));
  } catch (err) {
    setSendState(err.message, 'err');
  } finally {
    els.readConfig.disabled = false;
    renderLive();
  }
});

// ---- live frame probe (cmds 22/23) ------------------------------------------------

/**
 * A diagnostic single frame: a red→green→blue sweep across all 162 LEDs.
 * The gradient makes both failure modes visible at a glance — shuffled packs
 * would show colour jumps mid-sweep, and a wrong LED count would clip it.
 * Brightness 200/255 keeps it clearly lit without being harsh.
 */
function liveProbeBlob() {
  const colors = [];
  for (let i = 0; i < LED_COUNT; i++) {
    const t = i / (LED_COUNT - 1);
    let r = 0, g = 0, b = 0;
    if (t < 0.5) {
      const u = t * 2;           // 0..1 across the first half
      r = Math.round(255 * (1 - u));
      g = Math.round(255 * u);
    } else {
      const u = (t - 0.5) * 2;   // 0..1 across the second half
      g = Math.round(255 * (1 - u));
      b = Math.round(255 * u);
    }
    colors.push([r, g, b]);
  }
  return singleFrameBlob(200, colors);
}

els.sendLive.addEventListener('click', async () => {
  if (!link) {
    setSendState('Connect first.', 'err');
    return;
  }
  stopHeartbeat(); // the ritual is a strict sequence; nothing interleaves
  stopPolling();
  els.readConfig.disabled = true;
  els.sendLive.disabled = true;
  els.progress.hidden = false;
  els.progress.value = 0;
  setSendState('Sending live frame (cmds 22/23)…');
  try {
    await writeRgbFrame(link, liveProbeBlob(), {
      onProgress: (fraction) => { els.progress.value = fraction; },
    });
    setSendState('Live frame sent — display-only; the stored config keeps playing.', 'ok');
  } catch (err) {
    setSendState(err.message, 'err');
  } finally {
    els.progress.hidden = true;
    els.sendLive.disabled = false;
    els.readConfig.disabled = !link;
    startHeartbeat();
    startPolling();
  }
});

// ---- manual frame ------------------------------------------------------------------------

els.manualSend.addEventListener('click', async () => {
  if (!link) {
    setSendState('Connect first.', 'err');
    return;
  }
  const raw = els.manualCmd.value.trim();
  const cmd = /^0x/i.test(raw) ? parseInt(raw, 16) : parseInt(raw, 10);
  if (!Number.isInteger(cmd) || cmd < 0 || cmd > 255) {
    setSendState('Cmd must be a number 0–255 (dec or 0x hex).', 'err');
    return;
  }
  let payload;
  try {
    payload = parseHex(els.manualPayload.value);
  } catch (err) {
    setSendState(err.message, 'err');
    return;
  }
  try {
    if (els.manualWait.checked) {
      const r = await link.send(cmd, payload, { note: 'manual' });
      setSendState(r ? `Reply: ${toHex(r.raw)}` : 'No reply arrived.', r ? 'ok' : 'err');
    } else {
      await link.sendRaw(buildPacket(cmd, payload, link.variant === 'A', 0), 'manual');
      setSendState('Sent without waiting for a reply.');
    }
  } catch (err) {
    setSendState(err.message, 'err');
  }
});

// ---- monitor buttons ------------------------------------------------------------------------

els.copyLast.addEventListener('click', () => {
  const lastTx = [...(link ? link.log : [])].reverse().find((e) => e.dir === 'tx');
  if (!lastTx) return;
  copyText(lastTx.hex);
  const old = els.copyLast.textContent;
  els.copyLast.textContent = 'Copied!';
  setTimeout(() => { els.copyLast.textContent = old; }, 700);
});

els.clearLog.addEventListener('click', () => { els.log.textContent = ''; });

// ---- startup -----------------------------------------------------------------------------------

/**
 * Try to re-attach to a device this origin was granted before — WebHID grants
 * usually do not survive a reload, so this is usually a no-op. Otherwise, if
 * the fake dock is selected, connect to it straight away so the bench is
 * alive on load.
 */
(async function init() {
  const candidate = new DockLink({ fake: false, variant: els.variant.value });
  candidate.on('log', logLine);
  candidate.on('unsolicited', onUnsolicited);
  candidate.on('close', onClosed);
  try {
    if (await candidate.connectSaved()) {
      link = candidate;
      els.transport.value = 'hid';
      els.connect.textContent = 'Disconnect';
      setConnState('Re-attached to the dock (granted previously).', 'ok');
      els.dockInfo.hidden = false;
      els.readConfig.disabled = false;
      live.reset();
      startHeartbeat();
      startPolling();
      renderLive();
      refreshInfo();
      return;
    }
  } catch {
    // Nothing remembered — the Connect button handles the rest.
  }
  if (els.transport.value === 'fake') connect();
})();
