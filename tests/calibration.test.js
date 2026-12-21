import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  OPTICAL_DIAG_REGS,
  decodeOpticalDiagnostics,
  computeGripAngle,
  computeTrueDpi,
  createPollingTracker,
  getPollingWindow,
  pushPollingEvents,
  analyzePollingSamples,
  analyzeSwitchEvents,
  normalizeDoubleClickMs,
  createSwitchBench,
  pushSwitchDown,
  pushSwitchUp,
  pushWheelTick,
  resetSwitchTransient,
  recomputeSwitchBench,
  snapshotSwitchBench
} from '../src/lib/calibration.js';
import {createDriverStore} from '../src/store/driver.js';
import {DemoDevice} from '../advanced/demo.js';

const definitions = JSON.parse(readFileSync(new URL('../advanced/protocol-definitions.json', import.meta.url)));

test('decodeOpticalDiagnostics accurately parses PAW3950 Page 0 optical registers and grades surfaces', () => {
  const real = decodeOpticalDiagnostics({
    productId: 0x53,
    revisionId: 0x00,
    motion: 0x24,
    squal: 0x90,
    rawMean: 0x73,
    rawMax: 0x7a,
    rawMin: 0x3f,
    shutterLow: 0x00,
    shutterHigh: 0x02,
    mode: 0x83
  });
  assert.equal(real.isPaw3950, true);
  assert.equal(real.lifted, false);
  assert.equal(real.surfaceNormal, true);
  assert.equal(real.glassSurface, false);
  assert.equal(real.squal, 144);
  assert.equal(real.featuresCount, 576);
  assert.equal(real.squalGrade, 'excellent');
  assert.equal(real.contrast, 59);
  assert.equal(real.contrastGrade, 'high');
  assert.equal(real.shutter, 512);
  assert.equal(real.exposureState, 'balanced');
  assert.equal(real.awake, true);
  assert.equal(real.perfCode, 3);

  const flatStickyBit4 = decodeOpticalDiagnostics({
    productId: 0x53,
    motion: 0xb4, // flat cloth pad with sticky bit 4 set, bit 3 (Lift_Stat) = 0, bit 2 = 1
    squal: 134,
    rawMean: 108,
    rawMax: 127,
    rawMin: 66,
    shutterLow: 0x10,
    shutterHigh: 0x02,
    mode: 0x83
  });
  assert.equal(flatStickyBit4.lifted, false);
  assert.equal(flatStickyBit4.surfaceNormal, true);
  assert.equal(flatStickyBit4.glassSurface, false);

  const reflectiveGlass = decodeOpticalDiagnostics({
    productId: 0x53,
    motion: 0x30, // phone screen / glass: bit 3 (Lift_Stat) = 0, bit 2 = 0 (glass surface)
    squal: 90,
    rawMean: 82,
    rawMax: 127,
    rawMin: 108,
    shutterLow: 0xb8, // 184 ticks (AGC shortened shutter for glass)
    shutterHigh: 0x00,
    mode: 0x83
  });
  assert.equal(reflectiveGlass.lifted, false);
  assert.equal(reflectiveGlass.surfaceNormal, false);
  assert.equal(reflectiveGlass.glassSurface, true);
  assert.equal(reflectiveGlass.contrast, 19);
  assert.equal(reflectiveGlass.contrastGrade, 'low');
  assert.equal(reflectiveGlass.exposureState, 'bright');

  const liftedDark = decodeOpticalDiagnostics({
    productId: 0x53,
    motion: 0x3c, // bit 3 (Lift_Stat) set = lifted, bit 2 = 1
    squal: 30,
    rawMean: 22,
    rawMax: 40,
    rawMin: 10,
    shutterLow: 0xa0,
    shutterHigh: 0x07, // 1952 ticks
    mode: 0x00
  });
  assert.equal(liftedDark.lifted, true);
  assert.equal(liftedDark.surfaceNormal, true);
  assert.equal(liftedDark.glassSurface, false);
  assert.equal(liftedDark.squalGrade, 'poor');
  assert.equal(liftedDark.contrastGrade, 'normal');
  assert.equal(liftedDark.exposureState, 'dark');
  assert.equal(liftedDark.shutter, 1952);

  const liftedGlass = decodeOpticalDiagnostics({
    productId: 0x53,
    motion: 0x38, // lifting off glass: bit 3 = 1, bit 2 = 0
    squal: 23,
    rawMean: 10,
    rawMax: 30,
    rawMin: 10,
    shutterLow: 0x08,
    shutterHigh: 0x07,
    mode: 0x83
  });
  assert.equal(liftedGlass.lifted, true);
  assert.equal(liftedGlass.surfaceNormal, false);
  assert.equal(liftedGlass.glassSurface, true);
});

test('computeGripAngle reinforces bidirectional left/right swipes, computes linearity, and clamps to +/-30 deg', () => {
  const samples = [];
  const slope = Math.tan((6 * Math.PI) / 180);
  for (let i = 0; i < 20; i++) samples.push({dx: 10, dy: 10 * slope});
  for (let i = 0; i < 20; i++) samples.push({dx: -10, dy: -10 * slope});

  const res = computeGripAngle(samples, {currentAngle: 2});
  assert.equal(res.ready, true);
  assert.ok(Math.abs(res.tiltDeg - 6) < 0.05, `expected ~6 deg, got ${res.tiltDeg}`);
  assert.ok(res.linearity > 0.99);
  assert.equal(res.recommendedAngle, 8);

  const inv = computeGripAngle(samples, {currentAngle: 2, invertCompensation: true});
  assert.equal(inv.recommendedAngle, -4);

  const clamped = computeGripAngle(samples, {currentAngle: 28});
  assert.equal(clamped.recommendedAngle, 30);
});

test('computeTrueDpi measures physical ruler distance and quantizes compensated DPI to 50 DPI steps', () => {
  const counts = Math.round((100 / 25.4) * 1664);
  const res = computeTrueDpi(counts, 0, 100, 1600);
  assert.equal(res.ready, true);
  assert.equal(res.measuredDpi, 1664);
  assert.equal(res.deviationPct, 4);
  assert.equal(res.compensatedDpi, 1550);

  const shortDrag = computeTrueDpi(5, 0, 100, 1600);
  assert.equal(shortDrag.ready, false);
});

test('analyzePollingSamples computes Hz, median/P95/P99, MAD jitter, IPS, and 12-bin histogram', () => {
  const dts = Array.from({length: 100}, (_, i) => (i % 5 === 0 ? 1.05 : i % 5 === 1 ? 0.95 : 1.0));
  const counts = Array.from({length: 100}, () => 40);
  const res = analyzePollingSamples(dts, counts, 1600);
  assert.equal(res.ready, true);
  assert.equal(res.count, 100);
  assert.equal(res.avgHz, 1000);
  assert.equal(res.medianMs, 1);
  assert.equal(res.madUs, 0);
  assert.ok(res.peakIps > 24 && res.peakIps < 27);
  assert.equal(res.buckets.length, 12);

  const tr = createPollingTracker(500);
  const quantizedBatch = [];
  for (let ms = 100; ms <= 125; ms++) {
    for (let k = 0; k < 4; k++) quantizedBatch.push({timeStamp: ms, movementX: 4, movementY: 0});
  }
  pushPollingEvents(tr, quantizedBatch);
  const qRes = analyzePollingSamples(tr.intervals, tr.counts, 1600);
  assert.equal(qRes.ready, true);
  assert.equal(qRes.avgHz, 4000);
  assert.equal(qRes.medianMs, 0.25);

  const burstStream = [
    ...Array.from({length: 500}, () => 0.25),
    2.04,
    ...Array.from({length: 12}, () => 0.08),
    ...Array.from({length: 500}, () => 0.25)
  ];
  const bRes = analyzePollingSamples(burstStream, burstStream.map(() => 4), 1600);
  assert.equal(bRes.ready, true);
  assert.ok(bRes.peakHz >= 3950 && bRes.peakHz <= 4200, `expected 100 ms peakHz near 4000 Hz, got ${bRes.peakHz}`);

  const mixedStream = [
    ...Array.from({length: 400}, () => 0.5),
    ...Array.from({length: 600}, () => 0.25),
    ...Array.from({length: 400}, () => 0.5)
  ];
  const mRes = analyzePollingSamples(mixedStream, mixedStream.map(() => 4), 1600);
  assert.equal(mRes.ready, true);
  assert.equal(mRes.peakHz, 4000);
  assert.ok(mRes.avgHz < 3000);

  const tr8k = createPollingTracker(16000);
  const vsync8k = [];
  for (let frame = 0; frame < 30; frame++) {
    const ts = 100 + frame * 16.625;
    for (let k = 0; k < 133; k++) vsync8k.push({timeStamp: ts, movementX: 2, movementY: 0});
  }
  pushPollingEvents(tr8k, vsync8k);
  const res8k = analyzePollingSamples(tr8k.intervals, tr8k.counts, 1600, {peakWindowMs: 250});
  assert.equal(res8k.ready, true);
  assert.ok(res8k.avgHz >= 7950 && res8k.avgHz <= 8050, `expected ~8000 Hz from 133-event coalesced batches, got ${res8k.avgHz}`);
  assert.ok(res8k.peakHz >= 7950 && res8k.peakHz <= 8050, `expected ~8000 Hz 250ms peak, got ${res8k.peakHz}`);

  const trBurst = createPollingTracker(16000);
  const coarsened8k = [];
  let tMs = 100.0;
  for (let ms = 0; ms < 400; ms++) {
    coarsened8k.push(
      {timeStamp: tMs, movementX: 2, movementY: 0},
      {timeStamp: tMs, movementX: 2, movementY: 0},
      {timeStamp: tMs, movementX: 2, movementY: 0},
      {timeStamp: tMs + 0.1, movementX: 2, movementY: 0},
      {timeStamp: tMs + 0.1, movementX: 2, movementY: 0},
      {timeStamp: tMs + 0.1, movementX: 2, movementY: 0},
      {timeStamp: tMs + 0.2, movementX: 2, movementY: 0},
      {timeStamp: tMs + 0.2, movementX: 2, movementY: 0}
    );
    tMs += 1.0;
  }
  pushPollingEvents(trBurst, coarsened8k);
  const resCoarsened = analyzePollingSamples(trBurst.intervals, trBurst.counts, 1600, {peakWindowMs: 250});
  assert.equal(resCoarsened.ready, true);
  assert.ok(resCoarsened.avgHz >= 7950 && resCoarsened.avgHz <= 8050, `expected ~8000 Hz under 0.1ms coarsened micro-bursts, got ${resCoarsened.avgHz}`);
  assert.ok(resCoarsened.peakHz >= 7950 && resCoarsened.peakHz <= 8050, `expected ~8000 Hz 250ms peak, got ${resCoarsened.peakHz}`);

  const trTime = createPollingTracker(32000, {windowMs: 3000, wholeBucketMs: 1000});
  const evTime = [];
  let tCur = 1000.0;
  for (let i = 0; i < 8000; i++) {
    evTime.push({timeStamp: tCur, movementX: 2, movementY: 0});
    tCur += 0.25; // 2.0 s @ 4000 Hz
  }
  for (let i = 0; i < 3002; i++) {
    evTime.push({timeStamp: tCur, movementX: 2, movementY: 0});
    tCur += 1.0; // >3.0 s @ 1000 Hz so the 3.0 s active window contains exclusively 1K intervals
  }
  pushPollingEvents(trTime, evTime);
  const win = getPollingWindow(trTime);
  assert.ok(win.durationMs >= 2995 && win.durationMs <= 3005, `expected ~3000 ms fixed time window, got ${win.durationMs}`);
  assert.ok(win.intervals.length >= 2995 && win.intervals.length <= 3005, `expected ~3000 samples in 3s @ 1K, got ${win.intervals.length}`);
  assert.equal(win.wholeSecPeakHz, 4000);
  const resWhole = analyzePollingSamples(win.intervals, win.counts, 1600, {peakWindowMs: 1000, wholeBucket: true});
  assert.equal(resWhole.avgHz, 1000);
  assert.equal(resWhole.peakHz, 1000);

  const trGap = createPollingTracker(32000, {windowMs: 3000, wholeBucketMs: 1000});
  const evGap = [];
  let tGap = 100.0;
  for (let i = 0; i < 601; i++) { evGap.push({timeStamp: tGap, movementX: 2, movementY: 0}); tGap += 1.0; }
  tGap += 50.0;
  for (let i = 0; i < 601; i++) { evGap.push({timeStamp: tGap, movementX: 2, movementY: 0}); tGap += 1.0; }
  pushPollingEvents(trGap, evGap);
  assert.equal(getPollingWindow(trGap).wholeSecPeakHz, 0);

  const shortWhole = analyzePollingSamples(Array.from({length: 500}, () => 1.0), [], 1600, {peakWindowMs: 1000, wholeBucket: true});
  assert.equal(shortWhole.ready, true);
  assert.equal(shortWhole.peakHz, 0);
});

test('analyzeSwitchEvents flags real <25 ms double-click chatter and <8 ms micro holds without penalizing fast clicking', () => {
  const events = [
    {button: 0, type: 'down', t: 100},
    {button: 0, type: 'up', t: 140},
    {button: 0, type: 'down', t: 175},
    {button: 0, type: 'up', t: 215},
    {button: 0, type: 'down', t: 231},
    {button: 0, type: 'up', t: 237},
    {button: 2, type: 'down', t: 300},
    {button: 2, type: 'up', t: 350},
    {button: 2, type: 'down', t: 480},
    {button: 2, type: 'up', t: 535}
  ];
  const res = analyzeSwitchEvents(events, {chatterMs: 25, minHoldMs: 8});
  assert.equal(res.byButton[0].presses, 3);
  assert.equal(res.byButton[0].chatterCount, 1);
  assert.equal(res.byButton[0].microHoldCount, 1);
  assert.equal(res.byButton[0].minGapMs, 16);
  assert.equal(res.byButton[0].minHoldMs, 6);
  assert.equal(res.byButton[2].presses, 2);
  assert.equal(res.byButton[2].chatterCount, 0);
  assert.equal(res.byButton[2].minGapMs, 130);

  const edge = analyzeSwitchEvents([
    {button: 0, type: 'down', t: 100},
    {button: 0, type: 'up', t: 107.96},
    {button: 0, type: 'down', t: 132.92},
    {button: 0, type: 'up', t: 180}
  ], {chatterMs: 25, minHoldMs: 8});
  assert.equal(edge.byButton[0].microHoldCount, 1);
  assert.equal(edge.byButton[0].chatterCount, 1);
  assert.ok(edge.byButton[0].minHoldMs < 8, `expected < 8, got ${edge.byButton[0].minHoldMs}`);
  assert.ok(edge.byButton[0].minGapMs < 25, `expected < 25, got ${edge.byButton[0].minGapMs}`);
});

test('createSwitchBench supports unbounded counts, dual-criteria bounce/double detection, idle pause filtering, and wheel reverse glitches', () => {
  assert.equal(normalizeDoubleClickMs('80'), 80);
  assert.equal(normalizeDoubleClickMs('3'), 10);
  assert.equal(normalizeDoubleClickMs('999'), 500);
  assert.equal(normalizeDoubleClickMs('abc', 80), 80);

  const bench = createSwitchBench({doubleClickMs: 80, chatterMs: 25, minHoldMs: 8});

  let t = 1000;
  for (let i = 0; i < 300; i++) {
    assert.equal(pushSwitchDown(bench, 0, t).isAnomaly, false);
    assert.equal(pushSwitchDown(bench, 0, t + 1).ignored, true);
    assert.equal(pushSwitchUp(bench, 0, t + 50).isMicro, false);
    t += 150;
  }

  t += 10000;
  pushSwitchDown(bench, 0, t);
  pushSwitchUp(bench, 0, t + 300);
  const longBounce = pushSwitchDown(bench, 0, t + 306);
  assert.equal(longBounce.isChatter, true);
  assert.equal(longBounce.isDouble, false);
  assert.equal(longBounce.reason, 'bounce');
  pushSwitchUp(bench, 0, t + 350);

  t += 1000;
  pushSwitchDown(bench, 0, t);
  pushSwitchUp(bench, 0, t + 30);
  const slowDbl = pushSwitchDown(bench, 0, t + 62);
  assert.equal(slowDbl.isDouble, true);
  assert.equal(slowDbl.isChatter, false);
  assert.equal(slowDbl.reason, 'double');
  pushSwitchUp(bench, 0, t + 100);

  const bothHit = pushSwitchDown(bench, 0, t + 105);
  assert.equal(bothHit.isChatter, true);
  assert.equal(bothHit.isDouble, true);
  assert.equal(bothHit.reason, 'bounce');
  const micro = pushSwitchUp(bench, 0, t + 109);
  assert.equal(micro.isMicro, true);

  pushSwitchDown(bench, 2, t + 500);
  resetSwitchTransient(bench);

  assert.equal(pushWheelTick(bench, 120, 5000).isReverse, false);
  assert.equal(pushWheelTick(bench, 120, 5040).isReverse, false);
  assert.equal(pushWheelTick(bench, -120, 5080).isReverse, false);
  assert.equal(pushWheelTick(bench, -120, 5120).isReverse, false);
  assert.equal(pushWheelTick(bench, 120, 6000).isReverse, false);
  assert.equal(pushWheelTick(bench, -120, 6035).isReverse, false);
  assert.equal(pushWheelTick(bench, 120, 6070).isReverse, true);

  const snap = snapshotSwitchBench(bench);
  assert.equal(snap.byButton[0].presses, 305);
  assert.equal(snap.byButton[0].releases, 305);
  assert.equal(snap.byButton[0].doubleHits, 3);
  assert.equal(snap.byButton[0].chatterCount, 2);
  assert.equal(snap.byButton[0].doubleClickCount, 2);
  assert.equal(snap.byButton[0].microHoldCount, 1);
  assert.ok(snap.byButton[0].avgDownDownMs > 140 && snap.byButton[0].avgDownDownMs < 160, `unexpected avg ${snap.byButton[0].avgDownDownMs}`);
  assert.equal(snap.byButton[2].presses, 1);
  assert.equal(snap.byButton[2].isPressed, false);
  assert.equal(snap.wheel.down, 4);
  assert.equal(snap.wheel.up, 3);
  assert.equal(snap.wheel.reverseCount, 1);
  assert.deepEqual(snap.activeAnomalies, ['reverse', 'micro', 'bounce', 'double']);

  const stricter = recomputeSwitchBench(bench, {doubleClickMs: 15, chatterMs: 15});
  assert.equal(stricter.byButton[0].presses, 305);
  assert.equal(stricter.byButton[0].doubleHits, 2);
  assert.equal(stricter.byButton[0].doubleClickCount, 0);
  assert.equal(stricter.byButton[0].chatterCount, 2);
  assert.equal(stricter.byButton[0].microHoldCount, 1);
  assert.deepEqual(stricter.activeAnomalies, ['reverse', 'micro', 'bounce']);

  const restored = recomputeSwitchBench(bench, {doubleClickMs: 80, chatterMs: 25});
  assert.equal(restored.byButton[0].doubleHits, 3);
  assert.deepEqual(restored.activeAnomalies, ['reverse', 'micro', 'bounce', 'double']);
});

test('driver store readOpticalDiagnostics performs read-only op=7 queries and recognizes Rev 54+', async () => {
  for (const rev of [54, 55]) {
    const store = createDriverStore(definitions, {acquireDeviceLock: async () => () => {}});
    const device = new DemoDevice({implementationRevision: rev});
    device.collections = [{usagePage: 0xffff, featureReports: [{reportId: 0, items: [{reportCount: 64, reportSize: 8}]}]}];
    const sent = [];
    const origSend = device.sendFeatureReport.bind(device);
    device.sendFeatureReport = async (id, pkt) => { sent.push([...pkt]); await origSend(id, pkt); };

    try {
      await store.attach(device);
      assert.equal(store.state.connected, true);
      assert.equal(store.state.features.implementationRevision, rev);

      const beforeLen = sent.length;
      await store.readOpticalDiagnostics();
      const diagPackets = sent.slice(beforeLen);
      assert.equal(diagPackets.length, OPTICAL_DIAG_REGS.length);
      assert.ok(diagPackets.every(p => p[5] === 0x7e && p[9] === 7));
      assert.equal(store.state.opticalDiag.isPaw3950, true);
      assert.equal(store.state.opticalDiag.squal, 144);
      assert.equal(store.state.opticalDiag.shutter, 512);

      store.saveOpticalBaseline();
      assert.equal(store.state.opticalBaseline.squal, 144);
      store.clearOpticalBaseline();
      assert.equal(store.state.opticalBaseline, null);
    } finally {
      await store.disconnect();
    }
  }
});

test('peek automatically retries transient 0xA2 SPI-busy replies and surfaces clear error if sensor stays busy', async () => {
  const store = createDriverStore(definitions, {acquireDeviceLock: async () => () => {}});
  const device = new DemoDevice();
  device.collections = [{usagePage: 0xffff, featureReports: [{reportId: 0, items: [{reportCount: 64, reportSize: 8}]}]}];
  const origSend = device.sendFeatureReport.bind(device);

  const busyCounts = new Map([['0:8', 2], ['0:64', 2]]);
  let peekAttempts = 0;
  device.sendFeatureReport = async (id, pkt) => {
    await origSend(id, pkt);
    if (pkt[5] === 0x7e && pkt[9] === 7) {
      peekAttempts++;
      const key = `${pkt[10]}:${pkt[11]}`;
      const left = busyCounts.get(key) || 0;
      if (left > 0) {
        busyCounts.set(key, left - 1);
        device.reply = new Uint8Array(64);
        device.reply.set([0xa2, 0, pkt[2], 6, 1, 0x7e, 0x4c, 0x46, 1, 7, pkt[10], pkt[11]]);
      }
    }
  };

  try {
    await store.attach(device);
    await store.readOpticalDiagnostics();
    assert.equal(store.state.hasError, false);
    assert.equal(store.state.opticalDiag.rawMean, 0x73);
    assert.equal(store.state.opticalDiag.mode, 0x83);
    assert.equal(peekAttempts, OPTICAL_DIAG_REGS.length + 4);

    busyCounts.set('0:0', 99);
    await store.readOpticalDiagnostics();
    assert.equal(store.state.hasError, true);
    assert.equal(store.state.message, '传感器正忙或处于休眠态，请轻移鼠标唤醒后重试');

    let a3Attempts = 0;
    device.sendFeatureReport = async (id, pkt) => {
      await origSend(id, pkt);
      if (pkt[5] === 0x7e && pkt[9] === 7) {
        a3Attempts++;
        device.reply = new Uint8Array(64);
        device.reply.set([0xa3, 0, pkt[2], 6, 1, 0x7e, 0x4c, 0x46, 1, 7, pkt[10], pkt[11]]);
      }
    };
    await store.readOpticalDiagnostics();
    assert.equal(a3Attempts, 1);
    assert.equal(store.state.hasError, true);
    assert.equal(store.state.message, '设备拒绝命令（0xA3）');
  } finally {
    await store.disconnect();
  }
});
