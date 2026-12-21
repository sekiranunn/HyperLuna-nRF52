import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {decodeFeatures, formatFirmwareVersion, HYPERLUNA_VARIANT, MIN_REVISION} from '../advanced/features.js';
import {HidTransport, LunaClient, decodeProfile, encodeProfile} from '../advanced/protocol.js';
import {DemoDevice} from '../advanced/demo.js';
import {createDriverStore} from '../src/store/driver.js';

const definitions = JSON.parse(readFileSync(new URL('../advanced/protocol-definitions.json', import.meta.url)));

test('Rev 54+ exposes unified LUNA33_HYPERLUNA and rejects pre-Rev54 or retired variants', () => {
  assert.equal(MIN_REVISION, 54);
  assert.equal(HYPERLUNA_VARIANT.id, 2);
  for (const revision of [54, 55, 60, 61]) {
    const r = Uint8Array.from([161, 0, 0, 17, 1, 126, 76, 70, 1, 0, 76, 70, 51, 51, 1, 34, 32, 2, 41, 2, 5, revision, 7]);
    const f = decodeFeatures(r);
    assert.equal(f.name, 'LUNA33_HYPERLUNA');
    assert.equal(f.implementationRevision, revision);
    assert.equal(f.buttonCount, 5);
    for (const key of ['phase', 'phaseDiagnostics', 'phaseAudit', 'phaseReference']) assert.equal(f[key], undefined);
  }
  // Pre-Rev54 revisions are rejected with a clear upgrade prompt
  for (const oldRev of [2, 25, 48, 51, 52, 53]) {
    const r = Uint8Array.from([161, 0, 0, 17, 1, 126, 76, 70, 1, 0, 76, 70, 51, 51, 1, 34, 32, 2, 41, 2, 5, oldRev, 7]);
    assert.throws(() => decodeFeatures(r), /v1\.0\.0/);
  }
  assert.equal(formatFirmwareVersion(54), 'v1.0.0');
  assert.equal(formatFirmwareVersion(55), 'R55');
  assert.equal(formatFirmwareVersion(61), 'v2.0.0');
  assert.equal(formatFirmwareVersion(0), '');
  // Retired variants (including ABLOD id=6), old 19/21B replies, and legacy schema=1 are rejected
  for (const [id, mask, schema, keys] of [[1, 43, 2, 5], [3, 213, 2, 5], [4, 133, 2, 5], [5, 5, 2, 5], [6, 1, 0, 0], [2, 41, 1, 6]]) {
    const bad = Uint8Array.from([161, 0, 0, 17, 1, 126, 76, 70, 1, 0, 76, 70, 51, 51, 1, 34, 32, id, mask, schema, keys, 54, 7]);
    assert.throws(() => decodeFeatures(bad), /未识别/);
  }
  assert.throws(() => decodeFeatures(new Uint8Array(19)), /未识别/);
  assert.throws(() => decodeFeatures(new Uint8Array(21)), /未识别/);
});

test('profile edits never expose or transmit removed phase parameters', () => {
  const raw = Uint8Array.from([7, 0, 0, 0, 1, 159, 0, 0, 15, 0, 0, 0, 100, 0, 1, 0]);
  const value = decodeProfile(raw);
  assert.equal('lock' in value, false);
  assert.equal('lead' in value, false);
  const buttons = Array.from({length: 5}, () => ({enabled: true}));
  const out = encodeProfile(raw, {...value, buttons, lock: true, lead: 1000});
  assert.deepEqual([...out.slice(1, 4)], [0, 0, 0]);
  assert.equal(out[14], 1);
  assert.equal(out[15], 0);
});

test('Vue 3 store has no removed controls; reads stay read-only and reducedSmoothing survives legacy edits', async () => {
  const store = createDriverStore(definitions, {acquireDeviceLock: async () => () => {}});
  const device = new DemoDevice();
  device.collections = [{usagePage: 0xffff, featureReports: [{reportId: 0, items: [{reportCount: 64, reportSize: 8}]}]}];
  const requests = [];
  const send = device.sendFeatureReport.bind(device);
  device.sendFeatureReport = async (id, packet) => { requests.push([...packet]); return send(id, packet); };
  try {
    await store.attach(device);
    await store.readConfig();
    assert.equal(store.state.connected, true);
    assert.equal(store.state.features.implementationRevision, 54);
    assert.equal(store.state.draft.reducedSmoothing, false);
    for (const key of ['telemetry', 'counterRows', 'activity']) assert.equal(key in store.state, false);
    for (const method of ['readStatistics', 'toggleTelemetry', 'resetStatistics', 'exportLog']) assert.equal(store[method], undefined);
    assert.equal(definitions.counters.length, 32);
    assert.equal(store.state.draft.buttons.length, 5);
    assert.equal(store.dirty.value, false);
    assert.ok(!requests.some(p => p[5] === 126 && [2, 3, 4, 5, 6, 9, 11, 12, 13, 14, 15, 16].includes(p[9])));
    assert.equal(store.loadPreset, undefined);
    // Rev 54 reducedSmoothing toggle maps cleanly to raw[1] (0/1) and appears in diff
    store.state.draft.reducedSmoothing = true;
    const reqReduced = store.collectDraft();
    assert.equal(reqReduced.raw[1], 1);
    assert.ok(store.changeRows(reqReduced).some(row => row.name === '落地平滑减弱' && row.before === '关闭' && row.after === '开启'));
    await store.applyPendingChanges();
    assert.equal(device.slots[0][1], 1);
    assert.equal(device.regs.get('12:77'), 0x02);

    // Regression: editing polling/hyper/tracking while reducedSmoothing=true must NOT reset raw[1]
    requests.length = 0;
    store.state.legacy.tracking = 1;
    await store.applyPendingChanges();
    assert.equal(device.slots[0][1], 1);
    assert.equal(store.state.draft.reducedSmoothing, true);
    assert.equal(requests.filter(p => p[5] === 126 && p[9] === 2).length, 0);

    for (const file of [
      'src/store/driver.js', 'src/App.vue', 'src/components/PerformanceTab.vue',
      'src/components/ButtonsTab.vue', 'src/components/RegistersTab.vue',
      'advanced/features.js', 'i18n.js'
    ]) {
      const text = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
      assert.ok(!/draft\.(?:lock|lead)|features\.phase|phaseLead|相位调节|提前量/.test(text), file);
      if (file.startsWith('src/')) assert.ok(!/name="diagnostics"|features\.stats|固件计数器/.test(text), file);
    }
  } finally {
    await store.disconnect();
  }
});

test('save-state verification remains available without retired diagnostic operations', async () => {
  const device = new DemoDevice(), c = new LunaClient(new HidTransport(device, {interval: 1}), definitions);
  try {
    await c.info();
    assert.equal(c.telemetry, undefined);
    assert.equal(c.statistics, undefined);
    const status = await c.runtimeStatus();
    assert.equal(status.save, 2);
    assert.equal('phase' in status, false);
    for (const op of [3, 4, 5, 13, 14, 15, 16]) await assert.rejects(c.extension(op, 0));
    device.statusQueue = [1, 2];
    assert.equal((await c.waitForSave({interval: 0})).save, 2);
  } finally {
    await c.transport.close();
  }
});
