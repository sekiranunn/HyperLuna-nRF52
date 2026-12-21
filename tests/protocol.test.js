import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {
  packet, normalize, matches, HidTransport, LunaClient, RequestTimeout,
  decodeProfile, encodeProfile, validateRawLandingGuard, validateRawProfile, parseDecimalInt,
  isValidRawPhaseLock, isValidRawFrameSync, wrapPhaseErrorUs, decodeReceiverPhaseSync, decodeMousePhaseTelemetry,
  decodeMouseFrameSyncTelemetry, PHASE_TARGET_DEFAULT, FRAME_SYNC_DEFAULT_US,
  equal, validateLegacy, registerAddress,
  validateDpiStages, validateSleepSeconds, validateAngleTune
} from '../advanced/protocol.js';
import {DemoDevice} from '../advanced/demo.js';
import {createDriverStore} from '../src/store/driver.js';
import {decodeFeatures, HYPERLUNA_VARIANT} from '../advanced/features.js';
import {translate} from '../i18n.js';

const definitions = JSON.parse(readFileSync(new URL('../advanced/protocol-definitions.json', import.meta.url)));
const canonicalPath = new URL('../../lunafury-analysis/port/protocol-definitions.json', import.meta.url);
const fiveEnabled = () => Array.from({length: 5}, () => ({enabled: true}));

test('capability replies accept only unified Rev 54+ LUNA33_HYPERLUNA', () => {
  assert.throws(() => decodeFeatures(new Uint8Array(17)));
  assert.throws(() => decodeFeatures(new Uint8Array(19)));
  const reply = Uint8Array.from([
    0xa1, 0, 0, 17, 1, 0x7e, 76, 70, 1, 0, 76, 70, 51, 51, 1, 34, 32,
    HYPERLUNA_VARIANT.id, HYPERLUNA_VARIANT.mask, 2, 5, 54, 7
  ]);
  const f = decodeFeatures(reply);
  assert.equal(f.name, 'LUNA33_HYPERLUNA');
  assert.equal(f.implementationRevision, 54);
  for (const [offset, badVal] of [[17, 6], [18, 40], [19, 1], [20, 6], [21, 53], [22, 6]]) {
    const bad = reply.slice(); bad[offset] = badVal;
    assert.throws(() => decodeFeatures(bad));
  }
});

test('protocol definitions exactly match firmware preset indexes and counter order', {skip: !existsSync(canonicalPath)}, () => assert.deepEqual(definitions, JSON.parse(readFileSync(canonicalPath))));

test('feature payload has 64 bytes, target and length, no duplicated report ID', () => {
  const p = packet(0x7e, [76, 70, 1, 7, 24, 122], 1, 2);
  assert.equal(p.length, 64); assert.deepEqual([...p.slice(0, 12)], [0, 0, 2, 6, 1, 126, 76, 70, 1, 7, 24, 122]);
  assert.equal(packet(0x7e, [], 1, 0)[2], 0);
  assert.throws(() => packet(1, [256])); assert.throws(() => packet(1, new Array(59).fill(0)));
});

test('normalization handles DataView offsets, native 65-byte, and legacy Chromium 64-byte leading report ID', () => {
  const storage = Uint8Array.from([99, 0xa1, 0, 2, 1, 0, 0x85, 1, 88]);
  assert.deepEqual([...normalize(new DataView(storage.buffer, 1, 7))], [0xa1, 0, 2, 1, 0, 0x85, 1]);
  const native = new Uint8Array(65); native.set(storage.slice(1, 8), 1);
  assert.deepEqual([...normalize(native)], [0xa1, 0, 2, 1, 0, 0x85, 1]);
  // Legacy Windows Chromium (e.g. Edge 117 before kHidGetFeatureReportFix): 64-byte buffer with leading 0x00 report ID
  for (const status of [0xa1, 0xa2, 0xa3]) {
    const legacy = new Uint8Array(64);
    legacy.set([0, status, 0, 2, 1, 0, 0x85, 1], 0);
    assert.deepEqual([...normalize(new DataView(legacy.buffer))], [status, 0, 2, 1, 0, 0x85, 1]);
  }
  // Longest HyperLuna reply (62-byte receiver AFH spectrum, payload len 56) still fits inside 63 remaining bytes
  const legacyAfh = new Uint8Array(64);
  legacyAfh.set([0, 0xa1, 0, 1, 56, 0, 0x85, 0x41, 0x46, 1], 0);
  legacyAfh[62] = 0x5c;
  const normAfh = normalize(new DataView(legacyAfh.buffer));
  assert.equal(normAfh.length, 62);
  assert.equal(normAfh[0], 0xa1);
  assert.equal(normAfh[61], 0x5c);
  // Idle/in-progress 64-byte buffers with leading 0x00 (status 0x00 or 0xA0) stay unshifted and rejected by matches()
  const idle = new Uint8Array(64);
  assert.equal(matches(normalize(idle), 0x81, new Array(16).fill(0), 0), false);
  const busy = new Uint8Array(64); busy.set([0, 0xa0, 0, 2, 1, 0, 0x85, 1], 0);
  assert.equal(matches(normalize(busy), 0x85, [0], 0), false);
  assert.throws(() => normalize([0xa1, 0, 2, 59, 0, 0]));
  assert.throws(() => normalize([0xa1, 0, 2, 3, 0, 0, 1]));
});

test('HidTransport and LunaClient interoperate with legacy Windows Chromium 64-byte shifted feature reports', async () => {
  const wrapLegacyEdge117 = dev => {
    const orig = dev.receiveFeatureReport.bind(dev);
    dev.receiveFeatureReport = async id => {
      const view = await orig(id);
      const raw = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      const shifted = new Uint8Array(64);
      shifted[0] = 0;
      shifted.set(raw.subarray(0, 63), 1);
      return new DataView(shifted.buffer);
    };
    return dev;
  };
  for (const pid of [0x0032, 0x0033]) {
    const dev = wrapLegacyEdge117(new DemoDevice({productId: pid}));
    const t = new HidTransport(dev, {interval: 1}), c = new LunaClient(t, definitions);
    assert.match(await c.version(), /^\d+\.\d+\.\d+\.\d+$/);
    const slot = await c.activeProfile();
    assert.equal(slot, 1);
    const info = await c.info();
    assert.equal(info.magic, 'LF33');
    const rec = await c.read(slot);
    assert.equal(rec.raw.length, 16);
    if (pid === 0x0033) {
      const afh = await c.receiverAfh();
      assert.equal(afh.spectrum.length, 38);
      const lq = await c.receiverLinkQuality();
      assert.equal(lq.version, 1);
    }
    await t.close();
  }
  // Stock firmware 0xA3 rejection under Edge 117 shifted 64-byte buffer must return status 0xA3, not timeout
  const stockDev = wrapLegacyEdge117(new DemoDevice({productId: 0x0032}));
  const origSend = stockDev.sendFeatureReport.bind(stockDev);
  stockDev.sendFeatureReport = async (id, data) => {
    await origSend(id, data);
    if (data[4] === 1 && data[5] === 0x7e) {
      stockDev.reply = new Uint8Array(64);
      stockDev.reply.set([0xa3, 0, data[2], 4, 1, 0x7e, 0x4c, 0x46, 1, 0]);
    }
  };
  const ts = new HidTransport(stockDev, {interval: 1, timeout: 100}), cs = new LunaClient(ts, definitions);
  await assert.rejects(() => cs.info(), err => err.status === 0xa3);
  await ts.close();
});

test('cached extension replies must echo operation, profile, full write or register identity', async () => {
  const d = new DemoDevice();
  const request = [76, 70, 1, 2, 1, ...d.slots[0]];
  await d.sendFeatureReport(0, packet(126, request)); const reply = normalize(await d.receiveFeatureReport(0));
  assert.ok(matches(reply, 126, request));
  const stale = reply.slice(); stale[24] ^= 1; assert.equal(matches(stale, 126, request), false);
  assert.equal(matches(reply, 126, [76, 70, 1, 2, 2, ...d.slots[0]]), false);
  await d.sendFeatureReport(0, packet(126, [76, 70, 1, 7, 24, 122]));
  const peek = normalize(await d.receiveFeatureReport(0));
  assert.ok(matches(peek, 126, [76, 70, 1, 7, 24, 122]));
  assert.equal(matches(peek, 126, [76, 70, 1, 7, 24, 121]), false);
  assert.equal(matches(peek.slice(0, 12), 126, [76, 70, 1, 7, 24, 122]), false);
  assert.equal(matches(Uint8Array.from([0xa1, 0, 2, 2, 1, 128, 2, 64]), 128, [1, 0]), false);
  assert.equal(matches(Uint8Array.from([0xa1, 0, 2, 2, 0, 0x83, 1, 95]), 0x83, [0, 0], 0), true);
  // Receiver cmd=0x85 must distinguish 'AF' (sub 0/2/5), 'LQ' (sub 1/3), and 'PH' (sub 4) so stale cache never leaks
  const fakeAf = new Uint8Array(62); fakeAf.set([0xa1, 0, 1, 56, 0, 0x85, 0x41, 0x46, 1]);
  const fakeLq = new Uint8Array(36); fakeLq.set([0xa1, 0, 1, 30, 0, 0x85, 0x4c, 0x51, 1]);
  const fakePh = new Uint8Array(14); fakePh.set([0xa1, 0, 1, 8, 0, 0x85, 0x50, 0x48, 1, 1, 95, 0, 95, 1]);
  assert.equal(matches(fakeAf, 0x85, [], 0), true);
  assert.equal(matches(fakeAf, 0x85, [5, 56, 0], 0), true);
  assert.equal(matches(fakeAf, 0x85, [1], 0), false);
  assert.equal(matches(fakeAf, 0x85, [4], 0), false);
  assert.equal(matches(fakeLq, 0x85, [1], 0), true);
  assert.equal(matches(fakeLq, 0x85, [2], 0), false);
  assert.equal(matches(fakeLq, 0x85, [4], 0), false);
  assert.equal(matches(fakePh, 0x85, [4], 0), true);
  assert.equal(matches(fakePh, 0x85, [0], 0), false);
  assert.equal(matches(fakePh, 0x85, [5, 56, 0], 0), false);
});

test('editing supports 0.1 ms debounce, reducedSmoothing, and rejects invalid inputs', () => {
  const raw = Uint8Array.from([7, 0, 0, 0, 1, 0x9f, 0, 0, 15, 0, 0, 0, 100, 0, 0, 0]);
  const value = {...decodeProfile(raw), buttons: fiveEnabled(), post: 2.3, reducedSmoothing: true};
  const out = encodeProfile(raw, value);
  assert.equal(out[1], 1);
  assert.equal(out[5], 0x9f);
  assert.equal(decodeProfile(out).post, 2.3);
  assert.equal(decodeProfile(out).reducedSmoothing, true);
  for (const post of [NaN, Infinity, -1, 101, 0.15]) assert.throws(() => encodeProfile(raw, {...value, post}));
  assert.throws(() => encodeProfile(raw, {...value, fps: 35}));
  assert.throws(() => encodeProfile(raw, {...value, reducedSmoothing: 1}));
  assert.throws(() => encodeProfile(raw, {...value, buttons: []}));
  assert.equal(raw[8], 15);
  assert.throws(() => registerAddress(0, 127)); assert.throws(() => registerAddress(-1, 0));
});

test('DPI stages, sleep timeout, angle tuning, and charging battery validate and round-trip cleanly', async () => {
  assert.throws(() => validateDpiStages([], 1));
  assert.throws(() => validateDpiStages([{x: 825, y: 825}], 1));
  assert.throws(() => validateSleepSeconds(30));
  assert.throws(() => validateAngleTune(31));
  const d = new DemoDevice();
  d.battery = {charging: 1, percent: 94};
  const t = new HidTransport(d, {interval: 1}), c = new LunaClient(t, definitions);
  assert.deepEqual(await c.battery(), {charging: true, percent: 94});
  const dpi0 = await c.getDpi(1);
  assert.equal(dpi0.stages.length, 4); assert.equal(dpi0.activeStage, 3);
  await c.putDpi(1, [{x: 800, y: 800}, {x: 1600, y: 1600}, {x: 3200, y: 3200}], 2);
  const dpi1 = await c.getDpi(1);
  assert.deepEqual(dpi1.stages.map(s => s.x), [800, 1600, 3200]); assert.equal(dpi1.activeStage, 2);
  await c.putSleepSeconds(1, 0); assert.equal(d.sleepWire[0], 65535); assert.equal(await c.getSleepSeconds(1), 0);
  await c.putSleepSeconds(1, 600); assert.equal(await c.getSleepSeconds(1), 600);
  await c.putAngleTune(1, -12); assert.equal(await c.getAngleTune(1), -12);
  await c.putAngleTune(1, 8); assert.equal(await c.getAngleTune(1), 8);
  await t.close();
});

test('store input text validates timing fields and reserves unused wire bytes', () => {
  const device = new DemoDevice(), raw = [...device.slots[0]];
  const buttons = Array.from({length: 5}, () => ({pre: '0.0', post: '1.5', plock: '0', relock: '10', enabled: true}));
  const store = createDriverStore(definitions);
  store.setBase({raw, legacy: device.legacy[0], buttons, slot: 1, active: 1});
  const result = store.collectDraft();
  assert.equal(result.patch.post, 1.5); assert.deepEqual([...result.raw.slice(1, 4)], [0, 0, 0]);
  store.state.draft.buttons[0].post = ''; assert.throws(() => store.collectDraft());
  store.state.draft.buttons[0].post = 'invalid'; assert.throws(() => store.collectDraft());
});

test('concurrent requests serialize complete send/poll transactions', async () => {
  const d = new DemoDevice(), calls = [], original = d.sendFeatureReport.bind(d);
  d.sendFeatureReport = async (id, p) => { calls.push(`send-${p[10]}`); await original(id, p); };
  const receive = d.receiveFeatureReport.bind(d);
  d.receiveFeatureReport = async () => { calls.push(`recv-${d.reply[10]}`); return receive(); };
  const transport = new HidTransport(d, {interval: 1}), client = new LunaClient(transport, definitions);
  const results = await Promise.all([client.getProfile(1), client.getProfile(2)]);
  assert.equal(results[0][0], 7); assert.equal(results[1][0], 0);
  assert.deepEqual(calls, ['send-1', 'recv-1', 'send-2', 'recv-2']); await transport.close();
});

test('cached reports from the receiver target cannot satisfy a mouse-target request', async () => {
  const d = new DemoDevice(); let reads = 0; const original = d.receiveFeatureReport.bind(d);
  d.receiveFeatureReport = async () => {
    const result = await original(); reads++;
    if (reads === 1) result.setUint8(2, 0);
    return result;
  };
  const t = new HidTransport(d, {interval: 1}), client = new LunaClient(t, definitions);
  assert.equal((await client.getProfile(1))[0], 7); assert.equal(reads, 2); await t.close();
});

test('connecting and reading configuration and registers perform no writes', async () => {
  const records = [], t = new HidTransport(new DemoDevice(), {interval: 1, log: r => records.push(r)}), c = new LunaClient(t, definitions);
  await c.info(); await c.activeProfile(); await c.battery(); await c.read(1); await c.peek(24, 122);
  assert.ok(records.length >= 18); assert.ok(records.every(r => r.readonly === true)); await t.close();
});

test('read timeouts can retry; writes are never automatically resent', async () => {
  class NoReply extends DemoDevice {
    async sendFeatureReport() { this.sends = (this.sends || 0) + 1; }
    async receiveFeatureReport() { return new DataView(new Uint8Array(64).buffer); }
  }
  const d = new NoReply(), t = new HidTransport(d, {timeout: 3, interval: 1});
  await assert.rejects(t.exchange(126, [76, 70, 1, 1, 1]), RequestTimeout); assert.equal(d.sends, 3);
  d.sends = 0;
  await assert.rejects(t.exchange(126, [76, 70, 1, 6, 24, 122, 138]), RequestTimeout); assert.equal(d.sends, 1);
  // Receiver cmd=0x85: subcmd 0x01 (LQ read) & 0x04 (PH read) retry; subcmd 0x02/0x03/0x05 never retry!
  d.sends = 0;
  await assert.rejects(t.exchange(0x85, [1], 0, 1), RequestTimeout); assert.equal(d.sends, 3);
  d.sends = 0;
  await assert.rejects(t.exchange(0x85, [4], 0, 1), RequestTimeout); assert.equal(d.sends, 3);
  d.sends = 0;
  await assert.rejects(t.exchange(0x85, [2], 0, 1), RequestTimeout); assert.equal(d.sends, 1);
  d.sends = 0;
  await assert.rejects(t.exchange(0x85, [3], 0, 1), RequestTimeout); assert.equal(d.sends, 1);
  d.sends = 0;
  await assert.rejects(t.exchange(0x85, [5, 56, 0], 0, 1), RequestTimeout); assert.equal(d.sends, 1);
  // Mouse op=12 (QUIET_WINDOW) is mutating and NEVER retries!
  d.sends = 0;
  await assert.rejects(t.exchange(0x7e, [76, 70, 1, 12, 26]), RequestTimeout); assert.equal(d.sends, 1);
  await t.close();
});

test('write response timeout is resolved with readback, without repeating the write', async () => {
  const d = new DemoDevice(); let writes = 0; const original = d.sendFeatureReport.bind(d);
  d.sendFeatureReport = async (id, p) => {
    await original(id, p);
    if (p[5] === 126 && p[9] === 2) { writes++; d.reply.fill(0); }
  };
  const t = new HidTransport(d, {timeout: 4, interval: 1}), client = new LunaClient(t, definitions);
  const raw = await client.getProfile(1); raw[0] = 8;
  const result = await client.putProfile(1, raw);
  assert.equal(writes, 1); assert.equal(result.timeout, true); assert.ok(equal(await client.getProfile(1), raw)); await t.close();
});

test('writable settings validate mode and distinguish scan rate from polling', () => {
  const values = new DemoDevice().legacy[0]; assert.doesNotThrow(() => validateLegacy(values, 2));
  assert.throws(() => validateLegacy(values, 0));
  assert.throws(() => validateLegacy({...values, scan_sequence: 3}, 2));
  assert.throws(() => validateLegacy({...values, scan_rate: 8}, 2));
  assert.throws(() => validateLegacy({...values, scan_rate: 4}, 2));
  assert.throws(() => validateLegacy({...values, scan_rate: 2}, 2));
  assert.doesNotThrow(() => validateLegacy({...values, polling: 1, scan_rate: 128}, 0));
});

test('in-memory Rev 54 + Receiver V6 reads, writes, registers, and AFH/LQ telemetry work cleanly', async () => {
  const t = new HidTransport(new DemoDevice(), {interval: 1}), c = new LunaClient(t, definitions);
  assert.equal((await c.info()).magic, 'LF33');
  assert.equal(await c.version(), '0.0.26.0');
  const state = await c.read(1); assert.equal(state.legacy.scan_rate, 64); assert.equal(state.legacy.scan_sequence, 0);
  await c.putLegacy(1, 'scan_rate', 32); assert.equal((await c.read(1)).legacy.polling, 64);
  assert.equal(await c.peek(24, 122), 138); await c.poke(24, 122, 139); assert.equal(await c.peek(24, 122), 139);
  const afh = await c.receiverAfh();
  assert.ok(afh && afh.version === 1 && afh.activeCh === 2476 && afh.chTable.length === 5 && afh.spectrum.length === 38);
  assert.equal(afh.spectrum[0].mhz, 2404); assert.equal(afh.spectrum[37].mhz, 2478);
  assert.equal(afh.hopCount, 0); assert.equal(afh.scanCount, 1); assert.equal(afh.flags.v4Capable, true);
  // Receiver V6 subcmds: 0x01 live link quality, 0x02 manual 128-pass rescan, 0x03 atomic counter reset
  const lq = await c.receiverLinkQuality();
  assert.ok(lq && lq.version === 1 && lq.linkActive === true && lq.activeCh === 2476);
  assert.equal(lq.emaDbm, -47); assert.equal(lq.lastDbm, -47); assert.equal(lq.bestDbm, -44); assert.equal(lq.worstDbm, -52);
  assert.equal(lq.rxOkCount, 16420); assert.equal(lq.crcErrCount, 1);
  assert.deepEqual(lq.slotDbm, [-47, -49, null, null, null]);
  const rescanned = await c.rescanReceiverAfh();
  assert.equal(rescanned.scanCount, 2); assert.equal(rescanned.flags.manualScan, true); assert.equal(rescanned.lastPasses, 128);
  const resetLq = await c.resetReceiverLinkCounters();
  assert.equal(resetLq.hopCount, 0); assert.equal(resetLq.crcErrCount, 0); assert.equal(resetLq.rxOkCount, 0);
  assert.equal(resetLq.emaDbm, null); assert.equal(resetLq.linkActive, true);
  // Unlinked/idle state reports actual search channel & chIdx=0xFF
  t.device.receiverAfh.linkActive = false;
  const idleAfh = await c.receiverAfh();
  const idleLq = await c.receiverLinkQuality();
  assert.equal(idleAfh.linkActive, false); assert.equal(idleAfh.activeCh, 2433); assert.equal(idleAfh.chIdx, 0xff);
  assert.equal(idleLq.linkActive, false); assert.equal(idleLq.activeCh, 2433); assert.equal(idleLq.chIdx, 0xff);
  t.device.receiverAfh.linkActive = true;
  // Stock receiver rejecting cmd=0x85 returns null gracefully
  t.device.receiverAfh = null;
  assert.equal(await c.receiverAfh(), null);
  assert.equal(await c.receiverLinkQuality(), null);
  await t.close();
  // Wired device (target=0) skips cmd=0x85 cleanly and returns null
  const wired = new DemoDevice(); wired.productId = 0x0032;
  const tw = new HidTransport(wired, {interval: 1}), cw = new LunaClient(tw, definitions);
  assert.equal(await cw.receiverAfh(), null);
  assert.equal(await cw.receiverLinkQuality(), null);
  await tw.close();
});

test('Rev 54 quietWindow coordinates silent mouse window before Receiver V6 rescan', async () => {
  const d = new DemoDevice();
  const t = new HidTransport(d, {interval: 1}), c = new LunaClient(t, definitions);
  const info = await c.info();
  assert.equal(info.features.implementationRevision, 54);
  assert.equal(await c.requestMouseQuietWindow(500), 500);
  assert.equal(d.lastQuietWindowMs, 500);
  await assert.rejects(c.requestMouseQuietWindow(40), /50–500 ms/);
  await assert.rejects(c.requestMouseQuietWindow(510), /50–500 ms/);
  await t.close();

  // Store coordinated rescan: linked Rev 54 sends op=12 BEFORE 0x85 0x02; idle skips op=12
  const runStoreScan = async linkActive => {
    const dev = new DemoDevice();
    dev.receiverAfh.linkActive = linkActive;
    dev.collections = [{usagePage: 0xffff, featureReports: [{reportId: 0, items: [{reportCount: 64, reportSize: 8}]}]}];
    const order = [];
    const origSend = dev.sendFeatureReport.bind(dev);
    dev.sendFeatureReport = async (id, p) => {
      if (p[5] === 0x7e && p[9] === 12) order.push(`op12:${p[10] * 10}`);
      if (p[2] === 1 && p[4] === 0 && p[5] === 0x85) order.push(`rx85:${p[3] ? p[6] : 0}`);
      return origSend(id, p);
    };
    const store = createDriverStore(definitions, {acquireDeviceLock: async () => () => {}});
    await store.attach(dev);
    order.length = 0;
    await store.rescanReceiverAfh();
    const msg = store.state.message;
    await store.disconnect();
    return {order, msg};
  };

  const linked = await runStoreScan(true);
  assert.deepEqual(linked.order, ['rx85:1', 'op12:500', 'rx85:2', 'rx85:1']);
  assert.match(linked.msg, /鼠标静默/);

  const idle = await runStoreScan(false);
  assert.deepEqual(idle.order, ['rx85:1', 'rx85:2', 'rx85:1']);

  // guard() exclusivity during rescan + honest reporting on op=12 rejection & window overrun
  const devGuard = new DemoDevice();
  devGuard.collections = [{usagePage: 0xffff, featureReports: [{reportId: 0, items: [{reportCount: 64, reportSize: 8}]}]}];
  const origSendG = devGuard.sendFeatureReport.bind(devGuard);
  let batteryDuringRescan = 0;
  const storeG = createDriverStore(definitions, {acquireDeviceLock: async () => () => {}});
  await storeG.attach(devGuard);
  devGuard.sendFeatureReport = async (id, p) => {
    if (p[5] === 0x83) batteryDuringRescan++;
    if (p[2] === 1 && p[5] === 0x85 && p[6] === 2) {
      await storeG.readConfig();
    }
    return origSendG(id, p);
  };
  await storeG.rescanReceiverAfh();
  assert.equal(batteryDuringRescan, 0, 'guard() allowed concurrent HID traffic during quiet rescan!');

  // 1. op=12 rejection (0xA2): MUST abort BEFORE sending 0x85/0x02, preserve hop table, offer explicit force rescan
  const scanCountBeforeAbort = devGuard.receiverAfh.scanCount;
  const tableBeforeAbort = [...storeG.state.receiverAfh.chTable];
  let abortedRescanSent = 0;
  devGuard.sendFeatureReport = async (id, p) => {
    if (p[5] === 0x7e && p[9] === 12) {
      devGuard.reply.fill(0);
      devGuard.reply.set([0xa2, 0, 2, 0, 1, 0x7e]);
      return;
    }
    if (p[2] === 1 && p[5] === 0x85 && p[6] === 2) abortedRescanSent++;
    return origSendG(id, p);
  };
  await storeG.rescanReceiverAfh();
  assert.equal(abortedRescanSent, 0, 'op=12 0xA2 rejection must abort BEFORE sending 0x85/0x02!');
  assert.equal(devGuard.receiverAfh.scanCount, scanCountBeforeAbort);
  assert.deepEqual(storeG.state.receiverAfh.chTable, tableBeforeAbort);
  assert.equal(storeG.state.receiverRescanNeedsForce, true);
  assert.match(storeG.state.message, /已中止扫频/);

  // 1b. op=12 timeout (RequestTimeout): MUST abort BEFORE sending 0x85/0x02 and preserve hop table
  storeG.state.receiverRescanNeedsForce = false;
  devGuard.sendFeatureReport = async (id, p) => {
    if (p[5] === 0x7e && p[9] === 12) {
      devGuard.reply.fill(0);
      return;
    }
    if (p[2] === 1 && p[5] === 0x85 && p[6] === 2) abortedRescanSent++;
    return origSendG(id, p);
  };
  await storeG.rescanReceiverAfh();
  assert.equal(abortedRescanSent, 0, 'op=12 RequestTimeout must abort BEFORE sending 0x85/0x02!');
  assert.equal(devGuard.receiverAfh.scanCount, scanCountBeforeAbort);
  assert.equal(storeG.state.receiverRescanNeedsForce, true);
  assert.match(storeG.state.message, /已中止扫频/);

  // 2. op=12 slow start (> 135 ms): MUST abort BEFORE sending 0x85/0x02 and preserve hop table
  devGuard.sendFeatureReport = async (id, p) => {
    if (p[5] === 0x7e && p[9] === 12) {
      await new Promise(r => setTimeout(r, 120));
    }
    if (p[2] === 1 && p[5] === 0x85 && p[6] === 2) abortedRescanSent++;
    return origSendG(id, p);
  };
  await storeG.rescanReceiverAfh();
  assert.equal(abortedRescanSent, 0, 'Quiet window starting > 135 ms late must abort BEFORE sending 0x85/0x02!');
  assert.equal(devGuard.receiverAfh.scanCount, scanCountBeforeAbort);
  assert.equal(storeG.state.receiverRescanNeedsForce, true);
  assert.match(storeG.state.message, /启动耗时过长/);

  // 3. Explicit forced rescan skips op=12, updates hop table, marks quality='forced', clears needsForce
  let forcedOp12Sent = 0;
  devGuard.sendFeatureReport = async (id, p) => {
    if (p[5] === 0x7e && p[9] === 12) forcedOp12Sent++;
    return origSendG(id, p);
  };
  await storeG.rescanReceiverAfh({force: true});
  assert.equal(forcedOp12Sent, 0, 'Forced standard rescan must skip op=12!');
  assert.equal(devGuard.receiverAfh.scanCount, scanCountBeforeAbort + 1);
  assert.equal(storeG.state.receiverRescanQuality, 'forced');
  assert.equal(storeG.state.receiverRescanNeedsForce, false);
  assert.match(storeG.state.message, /强制普通/);

  // 4. Armed in time but sweep ends > 515 ms: new table already applied, honestly marked unconfirmed
  devGuard.sendFeatureReport = async (id, p) => {
    if (p[2] === 1 && p[5] === 0x85 && p[6] === 2) {
      await new Promise(r => setTimeout(r, 520));
    }
    return origSendG(id, p);
  };
  await storeG.rescanReceiverAfh();
  assert.equal(storeG.state.receiverRescanQuality, 'unconfirmed');
  assert.match(storeG.state.message, /未确认纯净/);

  // optical exclusivity + cached 3s chTable mismatch & generation alignment + u16 rollover
  devGuard.sendFeatureReport = origSendG;
  storeG.state.opticalDiagBusy = true;
  let scansWhileOpticalBusy = 0;
  devGuard.sendFeatureReport = async (id, p) => {
    if (p[2] === 1 && p[5] === 0x85 && p[6] === 2) scansWhileOpticalBusy++;
    return origSendG(id, p);
  };
  await storeG.rescanReceiverAfh();
  assert.equal(scansWhileOpticalBusy, 0, 'rescanReceiverAfh ran while opticalDiagBusy was true!');
  storeG.state.opticalDiagBusy = false;

  let afReads = 0;
  devGuard.sendFeatureReport = async (id, p) => {
    if (p[2] === 1 && p[5] === 0x85 && (p[3] === 0 || p[6] === 0)) afReads++;
    return origSendG(id, p);
  };
  devGuard.receiverAfh.scanCount += 1;
  devGuard.receiverAfh.chTable = [74, 50, 24, 4, 62];
  devGuard.receiverAfh.activeCh = 74;
  devGuard.receiverAfh.chIdx = 0;
  devGuard.receiverAfh.crcErrCount = 65535;
  await storeG.readReceiverLinkQuality();
  assert.equal(afReads, 1, 'Autonomous scanCount change did not trigger full AF spectrum refresh!');
  assert.equal(storeG.state.receiverRescanQuality, null, 'Autonomous scanCount change must clear stale manual rescan quality tag!');
  assert.equal(storeG.state.receiverAfh.scanCount, devGuard.receiverAfh.scanCount);
  assert.deepEqual(storeG.state.receiverAfh.chTable, [2474, 2450, 2424, 2404, 2462]);
  devGuard.receiverAfh.chTable = [72, 50, 24, 4, 62];
  devGuard.receiverAfh.activeCh = 72;
  await storeG.readReceiverLinkQuality();
  assert.equal(afReads, 2, 'Cached 3s chTable change without scanCount bump did not refresh AF!');
  assert.equal(storeG.state.receiverAfh.chTable[0], 2472);
  // Zero-packet interval -> receiverLqCrcRatePct must be null (no sample), NOT 0%!
  await new Promise(r => setTimeout(r, 220));
  await storeG.readReceiverLinkQuality();
  assert.equal(storeG.state.receiverLqRateHz, 0);
  assert.equal(storeG.state.receiverLqCrcRatePct, null, 'Zero-packet window must report null CRC rate (no sample), not 0%!');
  await new Promise(r => setTimeout(r, 220));
  devGuard.receiverAfh.rxOkCount += 100;
  devGuard.receiverAfh.crcErrCount = 1;
  await storeG.readReceiverLinkQuality();
  assert.ok(storeG.state.receiverLqCrcRatePct > 1.5 && storeG.state.receiverLqCrcRatePct < 2.5,
    `Modular CRC delta failed across u16 rollover: ${storeG.state.receiverLqCrcRatePct}`);
  await storeG.disconnect();
});

test('Receiver cmd=0x85 subcmd=0x05 manual channel pin, mode=0/1, bit 6 separation, and store recovery', async () => {
  const dev = new DemoDevice();
  const t = new HidTransport(dev, {interval: 1});
  const c = new LunaClient(t, definitions);

  // Input validation rejects odd/out-of-range channels and invalid modes
  for (const [mhz, mode] of [[2402, 0], [2405, 0], [2480, 0], [2456, 2], [2456, -1]]) {
    await assert.rejects(c.pinReceiverChannel(mhz, mode));
  }

  // Initial AFH has bit 6 (manualPin) and bit 3 (manualScan) clear
  const initAfh = await c.receiverAfh();
  assert.equal(initAfh.flags.manualPin, false);
  assert.equal(initAfh.flags.manualScan, false);
  assert.deepEqual(initAfh.chTable, [2476, 2424, 2464, 2412, 2442]);

  // mode=0 prepends new channel and preserves 4 backups, setting bit 6 only
  const pinNew = await c.pinReceiverChannel(2456, 0);
  assert.deepEqual(pinNew.chTable, [2456, 2476, 2424, 2464, 2412]);
  assert.equal(pinNew.activeCh, 2456);
  assert.equal(pinNew.chIdx, 0);
  assert.equal(pinNew.flags.manualPin, true);
  assert.equal(pinNew.flags.manualScan, false);
  const lqAfterPin = await c.receiverLinkQuality();
  assert.equal(lqAfterPin.flags.manualPin, true);
  assert.equal(lqAfterPin.flags.manualScan, false);

  // mode=0 on an existing backup promotes it to slot 0 without duplicating
  const pinExisting = await c.pinReceiverChannel(2424, 0);
  assert.deepEqual(pinExisting.chTable, [2424, 2456, 2476, 2464, 2412]);
  assert.equal(pinExisting.flags.manualPin, true);

  // mode=1 fills all 5 slots with the single target channel
  const pinLock = await c.pinReceiverChannel(2478, 1);
  assert.deepEqual(pinLock.chTable, [2478, 2478, 2478, 2478, 2478]);
  assert.equal(pinLock.activeCh, 2478);
  assert.equal(pinLock.flags.manualPin, true);

  // subcmd=0x02 rescan clears bit 6 (manualPin), sets bit 3 (manualScan), and restores diverse AFH table
  const restored = await c.rescanReceiverAfh();
  assert.equal(restored.flags.manualPin, false);
  assert.equal(restored.flags.manualScan, true);
  assert.deepEqual(restored.chTable, [2476, 2424, 2464, 2412, 2442]);
  await t.close();

  // Wired device rejects pinReceiverChannel cleanly
  const wired = new DemoDevice();
  wired.productId = 0x0032;
  const tw = new HidTransport(wired, {interval: 1});
  const cw = new LunaClient(tw, definitions);
  await assert.rejects(cw.pinReceiverChannel(2456, 0), /2\.4G/);
  await tw.close();

  // Store flow: mode=0, mode=1, autonomous bit-6 clear detected on LQ poll, and 0xA3 old-firmware degradation
  const devStore = new DemoDevice();
  devStore.collections = [{usagePage: 0xffff, featureReports: [{reportId: 0, items: [{reportCount: 64, reportSize: 8}]}]}];
  const store = createDriverStore(definitions, {acquireDeviceLock: async () => () => {}});
  await store.attach(devStore);

  assert.equal(await store.pinReceiverChannel(2456, {mode: 0}), true);
  assert.equal(store.state.receiverAfh.flags.manualPin, true);
  assert.equal(store.state.receiverAfh.chTable[0], 2456);
  assert.equal(store.state.receiverPinUnsupported, false);
  assert.match(store.state.message, /2456 MHz/);

  assert.equal(await store.pinReceiverChannel(2478, {mode: 1}), true);
  assert.deepEqual(store.state.receiverAfh.chTable, [2478, 2478, 2478, 2478, 2478]);
  assert.match(store.state.message, /锁定单信道 2478 MHz/);

  // Autonomous recovery clears bit 6 without bumping scanCount -> LQ poll must trigger full AF refresh
  let afRefreshes = 0;
  const origSend = devStore.sendFeatureReport.bind(devStore);
  devStore.sendFeatureReport = async (id, p) => {
    if (p[2] === 1 && p[5] === 0x85 && (p[3] === 0 || p[6] === 0)) afRefreshes++;
    return origSend(id, p);
  };
  devStore.receiverAfh.flags &= ~0x40;
  devStore.receiverAfh.chTable = [78, 50, 24, 68, 38];
  devStore.receiverAfh.activeCh = 78;
  await store.readReceiverLinkQuality();
  assert.equal(afRefreshes, 1, 'manualPin clear without scanCount bump must trigger full AF refresh');
  assert.equal(store.state.receiverAfh.flags.manualPin, false);
  assert.deepEqual(store.state.receiverAfh.chTable, [2478, 2450, 2424, 2468, 2438]);

  // Older receiver returning 0xA3 for subcmd=0x05 degrades cleanly and resets on manual readReceiverAfh
  devStore.sendFeatureReport = async (id, p) => {
    if (p[2] === 1 && p[5] === 0x85 && p[6] === 5) {
      devStore.reply.fill(0);
      devStore.reply.set([0xa3, 0, 1, 0, 0, 0x85]);
      return;
    }
    return origSend(id, p);
  };
  assert.equal(await store.pinReceiverChannel(2456, {mode: 0}), false);
  assert.equal(store.state.receiverPinUnsupported, true);
  assert.equal(store.state.hasError, true);
  devStore.sendFeatureReport = origSend;
  await store.readReceiverAfh({silent: false});
  assert.equal(store.state.receiverPinUnsupported, false);
  await store.disconnect();
});

test('Rev 54 customizable Lift & Landing Guard encodes canonically, validates bounds, and round-trips through store', async () => {
  const base = Uint8Array.from([7, 0, 0, 0, 1, 0x9f, 0, 0, 15, 0, 0, 0, 100, 0, 0, 0]);
  const def = {...decodeProfile(base), buttons: fiveEnabled()};
  assert.equal(def.landingProtection, true);
  assert.equal(def.landingMask, 0x03);
  assert.equal(def.landingHoldMs, 28);
  assert.equal(def.airborneFloorMs, 8);
  assert.equal(def.airborneLockout, false);

  // Canonical defaults keep raw[14]=0, raw[15]=0, raw[2]=0
  const encDef = encodeProfile(base, def, 34);
  assert.deepEqual([encDef[2], encDef[14], encDef[15]], [0, 0, 0]);

  // Custom hold + custom floor + 5-key mask
  const encCustom = encodeProfile(base, {
    ...def, landingHoldMs: 60, airborneFloorMs: 20, airborneLockout: false, landingMask: 0x1f
  }, 34);
  assert.deepEqual([encCustom[2], encCustom[14], encCustom[15]], [20, 0xfe, 60]);
  assert.deepEqual(decodeProfile(encCustom), {
    ...decodeProfile(base), landingHoldMs: 60, airborneFloorMs: 20, airborneLockout: false, landingMask: 0x1f
  });

  // Airborne lockout (255) + 0 ms hold + master OFF preserves custom settings
  const encLockOff = encodeProfile(base, {
    ...def, landingProtection: false, landingHoldMs: 0, airborneLockout: true, landingMask: 0x05
  }, 34);
  assert.deepEqual([encLockOff[2], encLockOff[14], encLockOff[15]], [255, 0x97, 0]);
  const decLockOff = decodeProfile(encLockOff);
  assert.equal(decLockOff.landingProtection, false);
  assert.equal(decLockOff.landingHoldMs, 0);
  assert.equal(decLockOff.airborneLockout, true);
  assert.equal(decLockOff.airborneFloorMs, 8);
  assert.equal(decLockOff.landingMask, 0x05);

  // Validation rejects out-of-range / fractional inputs and malformed raw packets
  for (const bad of [
    {landingHoldMs: -1}, {landingHoldMs: 101}, {landingHoldMs: 12.5},
    {airborneFloorMs: -1}, {airborneFloorMs: 101}, {airborneFloorMs: 4.5},
    {landingMask: -1}, {landingMask: 32}, {landingProtection: 1}, {airborneLockout: 1}
  ]) {
    assert.throws(() => encodeProfile(base, {...def, ...bad}, 34));
  }
  const badRaw1 = base.slice(); badRaw1[14] = 0x04; assert.throws(() => validateRawLandingGuard(badRaw1));
  const badRaw2 = base.slice(); badRaw2[2] = 8; assert.throws(() => validateRawLandingGuard(badRaw2));
  const badRaw3 = base.slice(); badRaw3[14] = 0x80; badRaw3[15] = 101; assert.throws(() => validateRawLandingGuard(badRaw3));
  const badRaw4 = base.slice(); badRaw4[14] = 0x80; badRaw4[2] = 200; assert.throws(() => validateRawLandingGuard(badRaw4));
  const badRaw5 = base.slice(); badRaw5[1] = 2; assert.throws(() => validateRawLandingGuard(badRaw5));

  // DemoDevice enforces Rev 54 op=2 validation and Vue store stages, translates, saves, and resets cleanly
  const dev = new DemoDevice();
  dev.collections = [{usagePage: 0xffff, featureReports: [{reportId: 0, items: [{reportCount: 64, reportSize: 8}]}]}];
  const store = createDriverStore(definitions, {acquireDeviceLock: async () => () => {}});
  await store.attach(dev);
  assert.equal(store.state.features.implementationRevision, 54);
  store.state.draft.landingHoldMs = '45';
  store.state.draft.airborneLockout = true;
  store.toggleLandingKey(2); // add MMB -> 0x07 (LMB, RMB, MMB)
  const draft = store.collectDraft();
  const rows = store.changeRows(draft);
  assert.deepEqual(rows.map(r => r.name), ['落地锁定', '空中防误触', '作用按键']);
  for (const lang of ['EN', 'JPN']) {
    store.languageChanged(lang);
    for (const row of rows) {
      if (lang === 'EN') {
        assert.ok(!/[\u4e00-\u9fff]/u.test(store.t(row.name)), row.name);
        assert.ok(!/[\u4e00-\u9fff]/u.test(store.t(row.before)), String(row.before));
        assert.ok(!/[\u4e00-\u9fff]/u.test(store.t(row.after)), String(row.after));
      } else {
        assert.ok(store.t(row.after).length > 0);
      }
    }
  }
  store.languageChanged('ZH');
  assert.equal(translate('α、β', 'EN'), 'α、β');
  for (const badTxt of ['', ' ', '1e2', '0x20', '28.5', '-1']) {
    assert.ok(Number.isNaN(parseDecimalInt(badTxt)), badTxt);
  }
  assert.equal(parseDecimalInt(' 28 '), 28);
  assert.equal(parseDecimalInt('0'), 0);
  await store.applyPendingChanges();
  assert.equal(store.dirty.value, false);
  assert.deepEqual([dev.slots[0][2], dev.slots[0][14], dev.slots[0][15]], [255, 0x9e, 45]);
  store.resetLandingDefaults();
  await store.applyPendingChanges();
  assert.deepEqual([dev.slots[0][2], dev.slots[0][14], dev.slots[0][15]], [0, 0, 0]);

  // Valid non-canonical Lift Guard bytes [raw[2]=8, raw[14]=0x8e, raw[15]=28] MUST NOT trigger op=2 on unrelated legacy edit!
  dev.slots[0][2] = 8; dev.slots[0][14] = 0x8e; dev.slots[0][15] = 28;
  await store.readConfig();
  let op2Sent = 0;
  const origSend = dev.sendFeatureReport.bind(dev);
  dev.sendFeatureReport = async (id, pkt) => {
    if (pkt[5] === 0x7e && pkt[9] === 2) op2Sent++;
    return origSend(id, pkt);
  };
  store.state.legacy.ripple = 1;
  assert.deepEqual(store.pendingChanges.value.rows.map(r => r.name), ['波纹控制']);
  await store.applyPendingChanges();
  assert.equal(op2Sent, 0, 'Unrelated legacy edit unexpectedly rewrote valid non-canonical Lift Guard bytes!');
  assert.deepEqual([dev.slots[0][2], dev.slots[0][14], dev.slots[0][15]], [8, 0x8e, 28]);
  await store.disconnect();

  // putProfile & DemoDevice reject raw[1]=2, raw[4]=2, raw[5]=0x01/0xA0, timing>1000, FPS=35, extra op=2 arg
  const devV = new DemoDevice();
  const tV = new HidTransport(devV, {interval: 1}), cV = new LunaClient(tV, definitions);
  await cV.info();
  const goodRaw = await cV.getProfile(1);
  for (const mutate of [
    r => { r[1] = 2; },
    r => { r[4] = 2; },
    r => { r[5] = 0x01; },
    r => { r[5] = 0xa0; },
    r => { r[0] = 35; },
    r => { r[6] = 0x00; r[7] = 0x04; }, // 1024 > 1000
  ]) {
    const bad = goodRaw.slice(); mutate(bad);
    assert.throws(() => validateRawProfile(bad, 34));
    await assert.rejects(cV.putProfile(1, bad));
    await assert.rejects(cV.extension(2, 1, ...bad));
  }
  await assert.rejects(cV.extension(2, 1, ...goodRaw, 0));
  await tV.close();
});

test('independent X/Y DPI edits, diff preview, and hardware round-trip through store', async () => {
  const dev = new DemoDevice();
  dev.collections = [{usagePage: 0xffff, featureReports: [{reportId: 0, items: [{reportCount: 64, reportSize: 8}]}]}];
  const store = createDriverStore(definitions, {acquireDeviceLock: async () => () => {}});
  await store.attach(dev);

  assert.deepEqual(
    {x: store.state.dpiDraft.stages[2].x, y: store.state.dpiDraft.stages[2].y},
    {x: 1600, y: 1600}
  );

  store.setActiveDpiValue(1800, 'x');
  store.setActiveDpiValue(1200, 'y');
  store.stepActiveDpi(50, 'y');
  assert.equal(store.state.dpiDraft.stages[2].x, 1800);
  assert.equal(store.state.dpiDraft.stages[2].y, 1250);

  const dpiRow = store.pendingChanges.value.rows.find(r => r.name === 'DPI 档位');
  assert.ok(dpiRow, 'expected DPI diff row');
  assert.ok(dpiRow.after.includes('1800/1250'), dpiRow.after);

  await store.applyPendingChanges();
  assert.equal(store.dirty.value, false);
  assert.deepEqual(dev.dpiStages[0][2], [1800, 1250]);
  assert.equal(store.state.base.dpiStages[2].x, 1800);
  assert.equal(store.state.base.dpiStages[2].y, 1250);

  store.setActiveDpiValue(2000);
  assert.equal(store.state.dpiDraft.stages[2].x, 2000);
  assert.equal(store.state.dpiDraft.stages[2].y, 2000);

  store.selectDpiStage(4);
  store.setActiveDpiValue(3200, 'x');
  store.setActiveDpiValue(2400, 'y');
  store.addDpiStage();
  assert.equal(store.state.dpiDraft.stages.at(-1).x, 3600);
  assert.equal(store.state.dpiDraft.stages.at(-1).y, 2800);

  await store.disconnect();
});

test('1-4 slot JSON export/import and one-click slot copy validate, confirm, and persist cleanly', async () => {
  const dev = new DemoDevice();
  dev.collections = [{usagePage: 0xffff, featureReports: [{reportId: 0, items: [{reportCount: 64, reportSize: 8}]}]}];
  const store = createDriverStore(definitions, {acquireDeviceLock: async () => () => {}});
  await store.attach(dev);

  // Configure distinct settings on Slot 1 (split X/Y DPI, Rev 54 reducedSmoothing, Lift Guard, per-button debounce, angle, sleep)
  store.setActiveDpiValue(1600, 'x');
  store.setActiveDpiValue(1200, 'y');
  store.state.draft.fps = 7;
  store.state.draft.reducedSmoothing = true;
  store.state.draft.landingHoldMs = 42;
  store.state.draft.airborneLockout = true;
  store.state.draft.landingMask = 0x07;
  store.state.draft.buttons[1] = {enabled: true, pre: 0.5, post: 1, plock: 2, relock: 4};
  store.state.sleepDraft = 600;
  store.state.angleTuneDraft = -5;
  await store.applyPendingChanges();
  assert.equal(store.dirty.value, false);

  // 1. Export all 4 slots into canonical JSON
  const backup = await store.buildAllProfilesBackup();
  assert.equal(backup.format, 'hyperluna-profiles-v1');
  assert.deepEqual(Object.keys(backup.slots).sort(), ['1', '2', '3', '4']);
  assert.deepEqual(backup.slots['1'].dpi.stages[2].x, 1600);
  assert.deepEqual(backup.slots['1'].dpi.stages[2].y, 1200);
  assert.equal(backup.slots['1'].reducedSmoothing, true);
  assert.equal(backup.slots['1'].landingHoldMs, 42);
  assert.equal(backup.slots['1'].airborneLockout, true);
  assert.equal(backup.slots['1'].landingMask, 0x07);
  assert.equal(backup.slots['1'].buttons[1].pre, 0.5);
  assert.equal(backup.slots['1'].sleepSeconds, 600);
  assert.equal(backup.slots['1'].angleTune, -5);

  // 2. Copy Slot 1 -> Slot 2 (single-slot copy opens field-level confirmation modal)
  await store.prepareCopySlot([2]);
  assert.equal(store.state.reviewVisible, true);
  assert.equal(store.state.reviewKicker, 'PROFILE COPY');
  assert.equal(store.state.reviewTitle, '复制配置 1 到配置 2');
  assert.ok(store.state.reviewRows.length >= 4);
  await store.confirmReview();
  assert.equal(store.state.reviewVisible, false);
  assert.deepEqual(dev.dpiStages[1][2], [1600, 1200]);
  assert.equal(dev.sleepWire[1], 600);
  assert.equal(dev.angleTune[1], -5);
  assert.deepEqual(Array.from(dev.slots[1]), Array.from(dev.slots[0]));
  assert.deepEqual(Array.from(dev.buttons[1][1]), Array.from(dev.buttons[0][1]));

  // Re-copying identical Slot 1 -> Slot 2 is a safe no-op
  await store.prepareCopySlot([2]);
  assert.equal(store.state.reviewVisible, false);
  assert.equal(store.state.message, '目标槽位与当前配置已完全一致，无需复制。');

  // 3. Multi-slot copy Slot 1 -> Slots 3 & 4
  await store.prepareCopySlot([3, 4]);
  assert.equal(store.state.reviewVisible, true);
  assert.equal(store.state.reviewRows.length, 2);
  await store.confirmReview();
  assert.deepEqual(dev.dpiStages[2][2], [1600, 1200]);
  assert.deepEqual(dev.dpiStages[3][2], [1600, 1200]);

  // 4. Import backup back onto modified mouse -> restores Slot 2/3/4 back to backup defaults
  const fakeFile = obj => ({
    size: JSON.stringify(obj).length,
    text: async () => JSON.stringify(obj)
  });
  await store.prepareImportProfiles(fakeFile(backup));
  assert.equal(store.state.reviewVisible, true);
  assert.equal(store.state.reviewKicker, 'PROFILE IMPORT');
  assert.equal(store.state.reviewTitle, '导入 3 组配置');
  await store.confirmReview();
  assert.equal(store.state.reviewVisible, false);
  assert.deepEqual(dev.dpiStages[1][2], [1600, 1600]);
  assert.equal(dev.sleepWire[1], 300);
  assert.equal(dev.angleTune[1], 0);
  assert.deepEqual(dev.dpiStages[0][2], [1600, 1200]);

  // 5. Importing identical backup again is a clean no-op
  await store.prepareImportProfiles(fakeFile(backup));
  assert.equal(store.state.reviewVisible, false);
  assert.equal(store.state.message, '导入配置与鼠标当前配置一致，无需写入。');

  // 6. Malformed format / invalid slot key are rejected without opening modal
  await store.prepareImportProfiles(fakeFile({format: 'wrong', slots: {}}));
  assert.equal(store.state.hasError, true);
  assert.equal(store.state.reviewVisible, false);

  await store.prepareImportProfiles(fakeFile({format: 'hyperluna-profiles-v1', slots: {'5': backup.slots['1']}}));
  assert.equal(store.state.hasError, true);
  assert.equal(store.state.reviewVisible, false);

  // 7. Dirty draft blocks copy/export/import
  store.setActiveDpiValue(2000, 'x');
  assert.equal(store.dirty.value, true);
  await store.prepareCopySlot([2]);
  assert.equal(store.state.hasError, true);
  assert.equal(store.state.reviewVisible, false);
  store.discardChanges();
  await store.disconnect();

  // 8. Wired USB (PID 0x0032) rejects importing >1000 Hz wireless backup cleanly
  const devWired = new DemoDevice();
  devWired.productId = 0x0032;
  devWired.legacy.forEach(l => { l.polling = 1; });
  devWired.collections = [{usagePage: 0xffff, featureReports: [{reportId: 0, items: [{reportCount: 64, reportSize: 8}]}]}];
  const storeWired = createDriverStore(definitions, {acquireDeviceLock: async () => () => {}});
  await storeWired.attach(devWired);
  await storeWired.prepareImportProfiles(fakeFile(backup));
  assert.equal(storeWired.state.hasError, true);
  assert.equal(storeWired.state.message, '有线回报率最高为 1000 Hz，请连接无线接收器后设置');
  assert.equal(storeWired.state.reviewVisible, false);
  await storeWired.disconnect();
});

test('Rev 55/56 USB Phase Lock raw[3] encoding, receiver PH telemetry, store diffs, backup gating, and non-canonical preservation', async () => {
  // Exhaustive 256-value raw[3] validation (Rev 56 vs Rev 61)
  const base = Uint8Array.from([7, 0, 0, 0, 1, 0x9f, 0, 0, 15, 0, 0, 0, 100, 0, 0, 0]);
  for (let b = 0; b < 256; b++) {
    const expectedFs = b === 2 || (b >= 0x40 && b <= 0x7f);
    const expected56 = b === 0 || b === 1 || (b >= 0x80 && b <= 0xfc);
    const expected61 = expected56 || expectedFs;
    assert.equal(isValidRawFrameSync(b), expectedFs, `fs raw[3]=${b}`);
    assert.equal(isValidRawPhaseLock(b), expected61, `raw[3]=${b}`);
    const probe = base.slice();
    probe[3] = b;
    if (expected56) {
      assert.doesNotThrow(() => validateRawProfile(probe, 34, 56));
    } else {
      assert.throws(() => validateRawProfile(probe, 34, 56));
    }
    if (expected61) {
      assert.doesNotThrow(() => validateRawProfile(probe, 34, 61));
    } else {
      assert.throws(() => validateRawProfile(probe, 34, 61));
      assert.throws(() => validateRawLandingGuard(probe));
    }
  }
  // Revision-specific gating on raw[3]
  const rawOff = base.slice(); rawOff[3] = 1;
  const rawCustom = base.slice(); rawCustom[3] = 0x80 | 80;
  assert.throws(() => validateRawProfile(rawOff, 34, 54));
  assert.doesNotThrow(() => validateRawProfile(rawOff, 34, 55));
  assert.throws(() => validateRawProfile(rawCustom, 34, 55));
  assert.doesNotThrow(() => validateRawProfile(rawCustom, 34, 56));

  // Wrap-around signed error math on 125 us period
  assert.equal(wrapPhaseErrorUs(95, 95), 0);
  assert.equal(wrapPhaseErrorUs(0, 124), 1);
  assert.equal(wrapPhaseErrorUs(124, 0), -1);
  assert.equal(wrapPhaseErrorUs(80, 95), -15);
  assert.equal(wrapPhaseErrorUs(32, 95), 62);
  assert.equal(wrapPhaseErrorUs(33, 95), -62);

  // encodeProfile / decodeProfile canonicalization & bounds
  const def = {...decodeProfile(base), buttons: fiveEnabled()};
  assert.equal(def.phaseLock, true);
  assert.equal(def.phaseTargetUs, PHASE_TARGET_DEFAULT);
  assert.equal(encodeProfile(base, def, 34)[3], 0);
  assert.equal(encodeProfile(base, {...def, phaseLock: false}, 34)[3], 1);
  assert.equal(encodeProfile(base, {...def, phaseLock: true, phaseTargetUs: 0}, 34)[3], 0x80);
  assert.equal(encodeProfile(base, {...def, phaseLock: true, phaseTargetUs: 80}, 34)[3], 0xd0);
  assert.equal(encodeProfile(base, {...def, phaseLock: true, phaseTargetUs: 124}, 34)[3], 0xfc);
  assert.equal(encodeProfile(base, {...def, phaseLock: true, phaseTargetUs: 95}, 34)[3], 0);
  assert.deepEqual(
    {phaseLock: decodeProfile(rawCustom).phaseLock, phaseTargetUs: decodeProfile(rawCustom).phaseTargetUs},
    {phaseLock: true, phaseTargetUs: 80}
  );
  for (const bad of [{phaseLock: 1}, {phaseTargetUs: -1}, {phaseTargetUs: 125}, {phaseTargetUs: 80.5}]) {
    assert.throws(() => encodeProfile(base, {...def, ...bad}, 34));
  }

  // decodeReceiverPhaseSync & client.receiverPhaseSync()
  const fakePhReply = Uint8Array.from([0xa1, 0, 1, 8, 0, 0x85, 0x50, 0x48, 1, 1, 95, 241, 80, 42]);
  assert.deepEqual(decodeReceiverPhaseSync(fakePhReply), {
    version: 1, usbHsLocked: true, targetPhaseUs: 95, lastErrUs: -15, lastPhaseUs: 80, phaseAckCount: 42
  });
  const fakePhUnlocked = Uint8Array.from([0xa1, 0, 1, 8, 0, 0x85, 0x50, 0x48, 1, 0, 95, 0, 0xff, 0]);
  assert.equal(decodeReceiverPhaseSync(fakePhUnlocked).lastPhaseUs, null);
  assert.equal(decodeReceiverPhaseSync(fakePhUnlocked).usbHsLocked, false);

  // Full Rev 56 store round-trip + live 'PH' update + non-canonical 0xDF preservation + backup export/import
  const dev56 = new DemoDevice({implementationRevision: 56});
  dev56.collections = [{usagePage: 0xffff, featureReports: [{reportId: 0, items: [{reportCount: 64, reportSize: 8}]}]}];
  const store56 = createDriverStore(definitions, {acquireDeviceLock: async () => () => {}});
  await store56.attach(dev56);
  assert.equal(store56.state.features.implementationRevision, 56);
  assert.equal(store56.state.receiverPhase.usbHsLocked, true);
  assert.equal(store56.state.receiverPhase.lastPhaseUs, 95);

  // 1. Disable Phase Lock -> single diff row, writes raw[3]=1
  store56.state.draft.phaseLock = false;
  assert.deepEqual(
    store56.pendingChanges.value.rows.map(r => [r.name, r.before, r.after]),
    [['USB 相位锁', '开启', '关闭']]
  );
  await store56.applyPendingChanges();
  assert.equal(dev56.slots[0][3], 1);
  assert.equal(store56.dirty.value, false);

  // 2. Re-enable with custom target 80 us -> 2 diff rows, writes raw[3]=0xD0, refreshes receiverPhase to 80 us
  store56.state.draft.phaseLock = true;
  store56.state.draft.phaseTargetUs = 80;
  assert.deepEqual(
    store56.pendingChanges.value.rows.map(r => [r.name, r.before, r.after]),
    [['USB 相位锁', '关闭', '开启'], ['目标相位', '95 µs', '80 µs']]
  );
  await store56.applyPendingChanges();
  assert.equal(dev56.slots[0][3], 0x80 | 80);
  assert.equal(store56.state.receiverPhase.lastPhaseUs, 80);
  assert.equal(wrapPhaseErrorUs(store56.state.receiverPhase.lastPhaseUs, 80), 0);

  // 3. Copy Slot 1 -> Slot 2 preserves custom phase target
  await store56.prepareCopySlot([2]);
  assert.equal(store56.state.reviewVisible, true);
  await store56.confirmReview();
  assert.equal(dev56.slots[1][3], 0x80 | 80);

  // 4. Export backup includes phaseLock & phaseTargetUs
  const backup56 = await store56.buildAllProfilesBackup();
  assert.equal(backup56.firmware.phaseLock, true);
  assert.equal(backup56.firmware.customPhaseTarget, true);
  assert.equal(backup56.slots['1'].phaseLock, true);
  assert.equal(backup56.slots['1'].phaseTargetUs, 80);

  // 5. Valid non-canonical raw[3]=0xDF (0x80|95) must NOT trigger op=2 on unrelated legacy edit
  dev56.slots[0][3] = 0x80 | 95;
  await store56.readConfig();
  let op2Count = 0;
  const origSend56 = dev56.sendFeatureReport.bind(dev56);
  dev56.sendFeatureReport = async (id, pkt) => {
    if (pkt[5] === 0x7e && pkt[9] === 2) op2Count++;
    return origSend56(id, pkt);
  };
  store56.state.legacy.ripple = 1;
  await store56.applyPendingChanges();
  assert.equal(op2Count, 0, 'Unrelated legacy edit rewrote valid non-canonical raw[3]=0xDF!');
  assert.equal(dev56.slots[0][3], 0x80 | 95);
  dev56.sendFeatureReport = origSend56;

  // 6. Manual readReceiverPhase works and degrades to null on non-Tier2 V6 receiver
  dev56.receiverPhaseSync.lastPhaseUs = 94;
  await store56.readReceiverPhase({silent: false});
  assert.equal(store56.state.receiverPhase.lastPhaseUs, 94);
  dev56.receiverPhaseSync = null;
  await store56.readReceiverPhase({silent: false});
  assert.equal(store56.state.receiverPhase, null);
  await store56.disconnect();

  // 7. Rev 55 mouse supports phaseLock ON/OFF (0/1) but rejects custom target backup import
  const dev55 = new DemoDevice({implementationRevision: 55});
  dev55.collections = [{usagePage: 0xffff, featureReports: [{reportId: 0, items: [{reportCount: 64, reportSize: 8}]}]}];
  const store55 = createDriverStore(definitions, {acquireDeviceLock: async () => () => {}});
  await store55.attach(dev55);
  store55.state.draft.phaseLock = false;
  await store55.applyPendingChanges();
  assert.equal(dev55.slots[0][3], 1);
  const fakeFile = obj => ({size: JSON.stringify(obj).length, text: async () => JSON.stringify(obj)});
  await store55.prepareImportProfiles(fakeFile(backup56));
  assert.equal(store55.state.hasError, true);
  assert.match(store55.state.message, /Rev 56/);
  await store55.disconnect();

  // 8. Rev 54 mouse rejects importing Rev 56 custom-phase backup cleanly, accepts default backup
  const dev54 = new DemoDevice({implementationRevision: 54});
  dev54.collections = [{usagePage: 0xffff, featureReports: [{reportId: 0, items: [{reportCount: 64, reportSize: 8}]}]}];
  const store54 = createDriverStore(definitions, {acquireDeviceLock: async () => () => {}});
  await store54.attach(dev54);
  await store54.prepareImportProfiles(fakeFile(backup56));
  assert.equal(store54.state.hasError, true);
  assert.match(store54.state.message, /Rev 56/);
  const defaultBackup = structuredClone(backup56);
  for (const s of Object.values(defaultBackup.slots)) { s.phaseLock = true; s.phaseTargetUs = 95; }
  await store54.prepareImportProfiles(fakeFile(defaultBackup));
  assert.equal(store54.state.hasError, false);
  assert.equal(store54.state.reviewVisible, true);
  await store54.confirmReview();
  assert.equal(dev54.slots[1][0], 7);
  assert.equal(dev54.slots[1][3], 0);
  await store54.disconnect();

  // 9. Wired USB returns null for receiverPhaseSync()
  const wired = new DemoDevice({implementationRevision: 56});
  wired.productId = 0x0032;
  const tw = new HidTransport(wired, {interval: 1}), cw = new LunaClient(tw, definitions);
  assert.equal(await cw.receiverPhaseSync(), null);
  assert.equal(await cw.mousePhaseTelemetry(), null);
  await tw.close();
});

test('Rev 57 LF33 Op 0x12 mouse phase telemetry decodes truthfully, degrades cleanly on Rev <= 56, and integrates in store', async () => {
  // 1. Direct decoder verification (signed slew/err, lock_ttl gating, custom raw[3], slot 1..4, rejects malformed)
  const validReply = Uint8Array.from([
    0xa1, 0, 2, 12, 1, 0x7e, 0x4c, 0x46, 1, 0x12,
    1, (256 - 5) & 0xff, 187, (256 - 2) & 0xff, 1, 0x80 | 80, 3, 42
  ]);
  assert.deepEqual(decodeMousePhaseTelemetry(validReply), {
    version: 1,
    slewRemUs: -5,
    lockTtlTicks: 187,
    lastErrUs: -2,
    phaseLocked: true,
    activeRaw3: 0x80 | 80,
    activeFrameSync: false,
    activeEnabled: true,
    activeTargetUs: 80,
    activeSlot: 3,
    acceptedSeq: 42
  });
  // Truthful lock gating: lockTtlTicks === 0 MUST yield phaseLocked === false even if raw flag byte were 1
  const expiredReply = validReply.slice(); expiredReply[12] = 0;
  assert.equal(decodeMousePhaseTelemetry(expiredReply).phaseLocked, false);
  // Active slot OFF (raw[3] === 1)
  const offReply = validReply.slice(); offReply[14] = 0; offReply[12] = 0; offReply[15] = 1;
  assert.equal(decodeMousePhaseTelemetry(offReply).activeEnabled, false);
  assert.equal(decodeMousePhaseTelemetry(offReply).activeTargetUs, PHASE_TARGET_DEFAULT);
  // Reject malformed version, slot, raw[3], exact length (!=18), or out-of-range v1 fields (P2-5)
  assert.throws(() => decodeMousePhaseTelemetry(validReply.slice(0, 17)));
  const overlong19 = Uint8Array.from([...validReply, 0]); overlong19[3] = 13;
  assert.throws(() => decodeMousePhaseTelemetry(overlong19));
  assert.equal(matches(overlong19, 0x7e, [0x4c, 0x46, 1, 0x12, 0], 1), false);
  for (const [idx, badVal] of [
    [10, 2], [11, 127], [11, 32], [11, (256 - 32) & 0xff],
    [12, 241], [12, 255], [13, 63], [13, (256 - 63) & 0xff],
    [14, 2], [14, 255], [15, 3], [15, 0x3f], [15, 0xfd], [16, 0], [16, 5]
  ]) {
    const bad = validReply.slice(); bad[idx] = badVal;
    assert.throws(() => decodeMousePhaseTelemetry(bad), `expected reject for idx=${idx} val=${badVal}`);
  }
  // Receiver PH strict v1 exact length (14 B) & field bounds, while preserving 0xFF unknown phase sentinel!
  const validPh = Uint8Array.from([0xa1, 0, 1, 8, 0, 0x85, 0x50, 0x48, 1, 1, 95, 0, 95, 7]);
  assert.equal(matches(validPh, 0x85, [4], 0), true);
  assert.equal(decodeReceiverPhaseSync(validPh).lastPhaseUs, 95);
  const unknownPh = validPh.slice(); unknownPh[12] = 0xff;
  assert.equal(decodeReceiverPhaseSync(unknownPh).lastPhaseUs, null);
  const overlongPh = Uint8Array.from([...validPh, 0]); overlongPh[3] = 9;
  assert.throws(() => decodeReceiverPhaseSync(overlongPh));
  assert.equal(matches(overlongPh, 0x85, [4], 0), false);
  for (const [idx, badVal] of [[8, 2], [9, 2], [10, 125], [11, 63], [11, (256 - 63) & 0xff], [12, 125], [12, 0xfe]]) {
    const bad = validPh.slice(); bad[idx] = badVal;
    assert.throws(() => decodeReceiverPhaseSync(bad), `expected PH reject for idx=${idx} val=${badVal}`);
  }

  // 2. matches() accepts 18-byte Op 0x12 reply and rejects truncated 0xA1 reply
  assert.equal(matches(validReply, 0x7e, [0x4c, 0x46, 1, 0x12, 0], 1), true);
  assert.equal(matches(validReply.slice(0, 17), 0x7e, [0x4c, 0x46, 1, 0x12, 0], 1), false);

  // 3. Rev 57 DemoDevice + store end-to-end: connect reads BOTH receiverPhase and mousePhase (no auto-poll!)
  const dev57 = new DemoDevice({implementationRevision: 57});
  dev57.collections = [{usagePage: 0xffff, featureReports: [{reportId: 0, items: [{reportCount: 64, reportSize: 8}]}]}];
  const store57 = createDriverStore(definitions, {acquireDeviceLock: async () => () => {}});
  await store57.attach(dev57);
  assert.equal(store57.state.features.implementationRevision, 57);
  assert.equal(store57.state.mousePhase.phaseLocked, true);
  assert.equal(store57.state.mousePhase.activeSlot, 1);
  assert.equal(store57.state.mousePhase.activeEnabled, true);
  assert.equal(store57.state.mousePhase.activeTargetUs, 95);

  // Disable Phase Lock on active slot 1 -> mousePhase reports activeEnabled=false, phaseLocked=false!
  store57.state.draft.phaseLock = false;
  await store57.applyPendingChanges();
  assert.equal(store57.state.mousePhase.activeEnabled, false);
  assert.equal(store57.state.mousePhase.phaseLocked, false);

  // Re-enable with custom target 80 us -> mousePhase reports activeEnabled=true, activeTargetUs=80, phaseLocked=true!
  store57.state.draft.phaseLock = true;
  store57.state.draft.phaseTargetUs = 80;
  await store57.applyPendingChanges();
  assert.equal(store57.state.mousePhase.activeEnabled, true);
  assert.equal(store57.state.mousePhase.activeTargetUs, 80);
  assert.equal(store57.state.mousePhase.phaseLocked, true);

  // P2-6a: Copy slot 2 (OFF) onto active slot 1 MUST refresh mousePhase immediately (no stale locked state!)
  dev57.slots[1][3] = 1; // Slot 2 has Phase Lock OFF
  await store57.changeSlot(2);
  await store57.prepareCopySlot([1]);
  assert.equal(store57.state.reviewVisible, true);
  await store57.confirmReview();
  assert.equal(store57.state.mousePhase.activeEnabled, false);
  assert.equal(store57.state.mousePhase.phaseLocked, false);

  // P2-6b: Import profiles re-enabling slot 1 MUST refresh mousePhase too!
  const backup = {
    format: 'hyperluna-profiles-v1',
    slots: {
      '1': {
        fps: store57.state.draft.fps,
        debounce: true, pre: 0, post: 1.5, plock: 0, relock: 10,
        landingProtection: true, reducedSmoothing: false,
        landingMask: 31, landingHoldMs: 30, airborneFloorMs: 10, airborneLockout: false,
        phaseLock: true, phaseTargetUs: 95,
        legacy: {...store57.state.base.legacy},
        buttons: store57.state.base.buttons.map(b => ({...b}))
      }
    }
  };
  await store57.prepareImportProfiles({size: 512, text: async () => JSON.stringify(backup)});
  assert.equal(store57.state.reviewVisible, true);
  await store57.confirmReview();
  assert.equal(store57.state.mousePhase.activeEnabled, true);
  assert.equal(store57.state.mousePhase.phaseLocked, true);

  // P2-6c + R4-4: Active slot reported by mousePhase syncs state.base.active, and changeSlot invalidates mismatched mousePhase!
  dev57.mousePhaseState.activeSlot = 3;
  await store57.readReceiverPhase({silent: false});
  assert.equal(store57.state.mousePhase.activeSlot, 3);
  assert.equal(store57.state.base.active, 3);
  await store57.changeSlot(2);
  assert.equal(store57.state.base.active, 1);
  assert.equal(store57.state.mousePhase, null);
  dev57.mousePhaseState.activeSlot = 1;
  await store57.changeSlot(1);
  await store57.readReceiverPhase({silent: true});
  assert.equal(store57.state.mousePhase.phaseLocked, true);

  // R4-4: Failed flash save invalidates stale lock immediately, and retrySave() refreshes mousePhase on success!
  dev57.saveState = 3;
  dev57.saveAttempts = 3;
  const origSaveSend = dev57.sendFeatureReport.bind(dev57);
  let failSaveOnce = true;
  dev57.sendFeatureReport = async (id, p) => {
    const res = await origSaveSend(id, p);
    if (failSaveOnce && p[5] === 0x7e && p[9] === 0x02) {
      dev57.saveState = 3;
      dev57.saveAttempts = 3;
    }
    return res;
  };
  store57.state.draft.phaseLock = false;
  await store57.applyPendingChanges();
  assert.equal(store57.state.hasError, true);
  assert.equal(store57.state.mousePhase, null);
  failSaveOnce = false;
  dev57.sendFeatureReport = origSaveSend;
  await store57.retrySave();
  assert.equal(store57.state.hasError, false);
  assert.equal(store57.state.mousePhase.activeEnabled, false);
  assert.equal(store57.state.mousePhase.phaseLocked, false);
  // Restore slot 1 phase lock ON for subsequent checks
  store57.state.draft.phaseLock = true;
  await store57.applyPendingChanges();
  assert.equal(store57.state.mousePhase.phaseLocked, true);

  // P2-6d + Minor-1 + R4-7: Single-side telemetry failure invalidates stale mousePhase, sets phaseReadError,
  // and emits partial-failure notice (never full-success notice)!
  const origSend57 = dev57.sendFeatureReport.bind(dev57);
  dev57.sendFeatureReport = async (id, p) => {
    if (p[5] === 0x7e && p[9] === 0x12) throw Error('模拟读取中断');
    return origSend57(id, p);
  };
  await store57.readReceiverPhase({silent: false});
  assert.equal(store57.state.mousePhase, null);
  assert.ok(store57.state.receiverPhase);
  assert.match(store57.state.phaseReadError, /模拟读取中断/);
  assert.equal(store57.state.message, '已刷新接收器状态，鼠标遥测读取失败');
  dev57.sendFeatureReport = origSend57;

  // Manual refresh recovers cleanly & clears phaseReadError!
  dev57.mousePhaseState.lastErrUs = -1;
  dev57.mousePhaseState.acceptedSeq = 99;
  dev57.receiverPhaseSync.lastPhaseUs = 79;
  await store57.readReceiverPhase({silent: false});
  assert.equal(store57.state.phaseReadError, '');
  assert.equal(store57.state.message, '已刷新相位锁定状态');
  assert.equal(store57.state.mousePhase.lastErrUs, -1);
  assert.equal(store57.state.mousePhase.acceptedSeq, 99);
  assert.equal(store57.state.receiverPhase.lastPhaseUs, 79);
  await store57.disconnect();
  assert.equal(store57.state.mousePhase, null);
  assert.equal(store57.state.phaseReadError, '');

  // 4. Wired USB Rev 57 (R4-5): untouched wireless high polling (64 = 4000 Hz) MUST NOT block saving unrelated
  //    settings (e.g. Phase Lock toggle), while actively changing polling > 1000 Hz over wired is still blocked!
  const wired57 = new DemoDevice({implementationRevision: 57});
  wired57.productId = 0x0032;
  wired57.collections = [{usagePage: 0xffff, featureReports: [{reportId: 0, items: [{reportCount: 64, reportSize: 8}]}]}];
  const storeW57 = createDriverStore(definitions, {acquireDeviceLock: async () => () => {}});
  await storeW57.attach(wired57);
  assert.equal(storeW57.state.base.legacy.polling, 64);
  assert.equal(storeW57.state.receiverPhase, null);
  assert.equal(storeW57.state.mousePhase.phaseLocked, false);
  assert.equal(storeW57.state.mousePhase.activeEnabled, true);
  assert.equal(storeW57.pendingChanges.value.error, '');
  // Toggling phase lock while leaving polling untouched (64) succeeds cleanly!
  storeW57.state.draft.phaseLock = false;
  assert.equal(storeW57.pendingChanges.value.error, '');
  await storeW57.applyPendingChanges();
  assert.equal(storeW57.state.hasError, false);
  assert.equal(storeW57.state.mousePhase.activeEnabled, false);
  // Actively changing polling to 128 (8000 Hz) over wired MUST still be blocked!
  storeW57.state.legacy.polling = 128;
  assert.match(storeW57.pendingChanges.value.error, /1000 Hz/);
  await storeW57.disconnect();
});

test('Rev 61 Optical Frame Sync mutual-exclusion encoding, Op 0x12 arg=1 telemetry, store diffs, and backup gating', async () => {
  const base = Uint8Array.from([7, 0, 0, 0, 1, 0x9f, 0, 0, 15, 0, 0, 0, 100, 0, 0, 0]);
  const def = {...decodeProfile(base), buttons: fiveEnabled()};
  assert.equal(def.frameSync, false);
  assert.equal(def.phaseLock, true);

  // Mutual exclusion in encodeProfile & decodeProfile
  assert.throws(() => encodeProfile(base, {...def, phaseLock: true, frameSync: true}, 34), /互斥/);
  const rawFs = encodeProfile(base, {...def, phaseLock: false, frameSync: true}, 34);
  assert.equal(rawFs[3], 2);
  const decFs = decodeProfile(rawFs);
  assert.equal(decFs.frameSync, true);
  assert.equal(decFs.phaseLock, false);
  assert.equal(decFs.phaseTargetUs, PHASE_TARGET_DEFAULT);

  // Preserve custom CLI-configured t_sync (0x40..0x7F) when editing unrelated fields!
  const rawCustomTs = base.slice();
  rawCustomTs[3] = 0x40 + 48; // 78 us explicit
  const decCustomTs = decodeProfile(rawCustomTs);
  assert.equal(decCustomTs.frameSync, true);
  assert.equal(decCustomTs.phaseLock, false);
  assert.equal(encodeProfile(rawCustomTs, {...decCustomTs, buttons: fiveEnabled(), fps: 8}, 34)[3], 0x40 + 48);
  // Turning off Frame Sync writes raw[3] = 1; turning on Phase Lock writes raw[3] = 0
  assert.equal(encodeProfile(rawFs, {...decFs, buttons: fiveEnabled(), frameSync: false, phaseLock: false}, 34)[3], 1);
  assert.equal(encodeProfile(rawFs, {...decFs, buttons: fiveEnabled(), frameSync: false, phaseLock: true}, 34)[3], 0);

  // Decode Op 0x12 arg=1 Frame Sync telemetry
  const fsReply = Uint8Array.from([
    0xa1, 0, 2, 12, 1, 0x7e, 0x4c, 0x46, 1, 0x12,
    1, 1, FRAME_SYNC_DEFAULT_US, 0x14, 3, 0x34, 0x12, 2
  ]);
  assert.deepEqual(decodeMouseFrameSyncTelemetry(fsReply), {
    version: 1, active: true, tSyncUs: 78, savedReg42: 0x14, skipCount: 3, armCount: 0x1234, enterCount: 2
  });
  for (const [idx, badVal] of [[10, 0], [11, 2], [12, 29], [12, 94]]) {
    const bad = fsReply.slice(); bad[idx] = badVal;
    assert.throws(() => decodeMouseFrameSyncTelemetry(bad), `expected reject for idx=${idx} val=${badVal}`);
  }

  // Full Rev 61 store round-trip + mutual exclusion + Op 0x12 arg=1 + backup export/import gating
  const dev61 = new DemoDevice({implementationRevision: 61});
  dev61.collections = [{usagePage: 0xffff, featureReports: [{reportId: 0, items: [{reportCount: 64, reportSize: 8}]}]}];
  const store61 = createDriverStore(definitions, {acquireDeviceLock: async () => () => {}});
  await store61.attach(dev61);
  assert.equal(store61.state.mouseFrameSync.active, false);
  assert.equal(store61.state.draft.phaseLock, true);
  assert.equal(store61.state.draft.frameSync, false);

  // Enable Frame Sync (3-way sync mode -> single unified diff row: USB 相位锁 -> 光学帧同步!)
  store61.state.draft.frameSync = true;
  store61.state.draft.phaseLock = false;
  const rows = store61.pendingChanges.value.rows;
  assert.ok(rows.some(r => r.name === '同步模式' && r.before === 'USB 相位锁' && r.after === '光学帧同步'));
  assert.ok(!rows.some(r => r.name === 'USB 相位锁' || r.name === '光学帧同步'));
  await store61.applyPendingChanges();
  assert.equal(store61.state.hasError, false);
  assert.equal(dev61.slots[0][3], 2);
  assert.equal(store61.state.mousePhase.activeFrameSync, true);
  assert.equal(store61.state.mousePhase.activeEnabled, true);
  assert.equal(store61.state.mousePhase.phaseLocked, true);
  assert.equal(store61.state.mouseFrameSync.active, true);
  assert.equal(store61.state.mouseFrameSync.tSyncUs, 78);

  // Export backup includes frameSync: true, and importing it onto a Rev 60 mouse is cleanly rejected!
  const backup61 = await store61.buildAllProfilesBackup();
  assert.equal(backup61.firmware.frameSync, true);
  assert.equal(backup61.slots['1'].frameSync, true);
  assert.equal(backup61.slots['1'].phaseLock, false);
  await store61.disconnect();
  assert.equal(store61.state.mouseFrameSync, null);

  const dev60 = new DemoDevice({implementationRevision: 60});
  dev60.collections = [{usagePage: 0xffff, featureReports: [{reportId: 0, items: [{reportCount: 64, reportSize: 8}]}]}];
  const store60 = createDriverStore(definitions, {acquireDeviceLock: async () => () => {}});
  await store60.attach(dev60);
  assert.equal(store60.state.mouseFrameSync, null);
  const file61 = {size: 1024, async text() { return JSON.stringify(backup61); }};
  await store60.prepareImportProfiles(file61);
  assert.equal(store60.state.hasError, true);
  assert.match(store60.state.message, /Rev 61/);
  await store60.disconnect();
});

test('JavaScript LF33 client executes extension protocol on the actual patched Rev 54 ARM model', {timeout: 60000, skip: !existsSync(new URL('../../.hyperdrako-analysis-venv/Scripts/python.exe', import.meta.url)) || !existsSync(canonicalPath)}, async () => {
  const python = fileURLToPath(new URL('../../.hyperdrako-analysis-venv/Scripts/python.exe', import.meta.url));
  const worker = fileURLToPath(new URL('./arm-worker.py', import.meta.url));
  const child = spawn(python, ['-X', 'utf8', '-B', worker], {stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true});
  const waiting = []; let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('error', e => { while (waiting.length) waiting.shift().reject(e); });
  child.on('exit', code => { while (waiting.length) waiting.shift().reject(Error(`ARM worker exited ${code}: ${stderr}`)); });
  const lines = createInterface({input: child.stdout});
  lines.on('line', line => {
    const pending = waiting.shift(); if (!pending) return;
    try { const data = JSON.parse(line); if (data.error) pending.reject(Error(data.error)); else pending.resolve(Uint8Array.from(data.reply)); } catch (e) { pending.reject(e); }
  });
  const transport = {
    exchange(command, payload, group = 1) {
      return new Promise((resolve, reject) => { waiting.push({resolve, reject}); child.stdin.write(JSON.stringify({command, payload: Array.from(payload), group}) + '\n'); });
    }
  };
  try {
    const client = new LunaClient(transport, definitions);
    const info = await client.info();
    assert.equal(info.counterCount, 32);
    assert.equal(info.features.implementationRevision, 54);
    const raw = await client.getProfile(1);
    const requested = encodeProfile(raw, {
      fps: 7, reducedSmoothing: true, landingProtection: true,
      buttons: fiveEnabled(), pre: 0, post: 1.5, plock: 0, relock: 10
    });
    await client.putProfile(1, requested);
    assert.deepEqual(decodeProfile(await client.getProfile(1)), decodeProfile(requested));
    for (let slot = 2; slot <= 4; slot++) assert.equal((await client.getProfile(slot)).length, 16);
    const old = await client.peek(24, 122); await client.poke(24, 122, 138); assert.equal(await client.peek(24, 122), 138); await client.poke(24, 122, old);
  } finally { child.stdin.end(); lines.close(); child.kill(); }
});

test('Rev61 imports optical timing across different destination profiles without losing explicit values', async () => {
  const device = new DemoDevice({implementationRevision: 61});
  device.collections = [{usagePage: 0xffff, featureReports: [{reportId: 0, items: [{reportCount: 64, reportSize: 8}]}]}];
  const store = createDriverStore(definitions, {acquireDeviceLock: async () => () => {}});
  await store.attach(device);
  try {
    const file = backup => ({size: 2048, text: async () => JSON.stringify(backup)});
    for (const [src, dest] of [[0x4e, 0x70], [0x70, 2], [2, 0x4e], [0x4e, 0]]) {
      device.slots[0][3] = src;
      const backup = await store.buildAllProfilesBackup();
      assert.equal(backup.slots[1].frameSyncRaw, src);
      device.slots[0][3] = dest;
      await store.prepareImportProfiles(file(backup));
      assert.equal(store.state.reviewVisible, true);
      await store.confirmReview();
      assert.equal(store.state.hasError, false, store.state.message);
      assert.equal(device.slots[0][3], src);
    }
    const backup = await store.buildAllProfilesBackup();
    delete backup.slots[1].frameSyncRaw;
    device.slots[0][3] = 0x51;
    await store.prepareImportProfiles(file(backup));
    assert.equal(store.state.reviewVisible, false);
    assert.equal(device.slots[0][3], 0x51);
    for (const bad of [0, 1, 3, 63, 128, 70.5, null, '78']) {
      backup.slots[1].frameSyncRaw = bad;
      await store.prepareImportProfiles(file(backup));
      assert.equal(store.state.hasError, true);
      assert.equal(store.state.reviewVisible, false);
    }
  } finally { await store.disconnect(); }
});
