import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {nextTick} from 'vue';
import {HidTransport, LunaClient, packet, normalize, matches, decodeProfile, encodeProfile} from '../advanced/protocol.js';
import {decodeFeatures} from '../advanced/features.js';
import {DemoDevice} from '../advanced/demo.js';
import {createDriverStore} from '../src/store/driver.js';

const definitions = JSON.parse(readFileSync(new URL('../advanced/protocol-definitions.json', import.meta.url)));
const client = device => new LunaClient(new HidTransport(device, {interval: 1, timeout: 12}), definitions);

test('Rev 54 info recognizes unified capabilities and rejects unknown flags or older revisions', async () => {
  const device = new DemoDevice();
  await device.sendFeatureReport(0, packet(126, [76, 70, 1, 0]));
  const reply = normalize(await device.receiveFeatureReport(0));
  assert.equal(reply.length, 23);
  const features = decodeFeatures(reply);
  assert.equal(features.name, 'LUNA33_HYPERLUNA');
  assert.equal(features.implementationRevision, 54);
  assert.equal(features.buttonCount, 5);
  for (const [offset, value] of [[17, 6], [18, 1], [19, 1], [20, 6], [21, 53], [22, 135]]) {
    const bad = reply.slice(); bad[offset] = value;
    assert.throws(() => decodeFeatures(bad));
  }
});

test('landing protection updates negotiated profile bytes cleanly and validates booleans', () => {
  const old = Uint8Array.from([7, 0, 0, 0, 1, 0x9f, 0, 0, 15, 0, 0, 0, 100, 0, 0, 0]);
  const buttons = Array.from({length: 5}, () => ({enabled: true}));
  const draft = {...decodeProfile(old), buttons, landingProtection: true};
  const encoded = encodeProfile(old, draft);
  assert.deepEqual(encoded.slice(0, 14), old.slice(0, 14));
  assert.deepEqual([...encoded.slice(14)], [0, 0]);
  draft.landingProtection = false;
  assert.deepEqual([...encodeProfile(old, draft).slice(14)], [1, 0]);
  assert.throws(() => encodeProfile(old, {...draft, landingProtection: 1}));
});

test('save confirmation waits through pending and bounded retries, then exposes permanent failures', async () => {
  const device = new DemoDevice(), c = client(device);
  await c.info();
  device.statusQueue = [1, 0x13, 0x23, 2];
  device.invalidAges = 0xFEDCBA98;
  device.clockPaused = 1;
  const seen = [];
  const final = await c.waitForSave({interval: 0, onStatus: s => seen.push(s.save)});
  assert.deepEqual(seen, [1, 3, 3, 2]);
  assert.equal(final.invalidAges, 0xFEDCBA98);
  assert.equal(final.clockPaused, true);
  device.saveState = 0x33; device.saveError = 9;
  await assert.rejects(c.waitForSave(), /保存失败/);
  assert.equal((await c.runtimeStatus()).attempts, 3);
  assert.equal((await c.retrySave({interval: 0})).save, 2);
  device.saveState = 1;
  await assert.rejects(c.waitForSave({timeout: 0}), /尚未确认/);
  await c.transport.close();
});

test('lost retry-save acknowledgement never causes a second mutation', async () => {
  const device = new DemoDevice(), c = client(device);
  await c.info();
  const send = device.sendFeatureReport.bind(device); let writes = 0;
  device.sendFeatureReport = async (id, p) => { await send(id, p); if (p[5] === 126 && p[9] === 11) { writes++; device.reply.fill(0); } };
  const result = await c.retrySave({interval: 0});
  assert.equal(writes, 1);
  assert.equal(result.save, 2);
  await c.transport.close();
});

test('runtime responses reject truncated packets and unsupported status values', async () => {
  const device = new DemoDevice(), c = client(device);
  await c.info();
  await device.sendFeatureReport(0, packet(126, [76, 70, 1, 10, 0]));
  const reply = normalize(await device.receiveFeatureReport(0));
  assert.ok(matches(reply, 126, [76, 70, 1, 10, 0]));
  assert.ok(!matches(reply.slice(0, 17), 126, [76, 70, 1, 10, 0]));
  for (const [offset, value] of [[10, 4], [10, 0x43], [11, 4], [12, 2]]) {
    const bad = reply.slice(); bad[offset] = value;
    assert.throws(() => c.decodeStatus(bad));
  }
  await c.transport.close();
});

test('independent editor preserves other switches and confirms flash before claiming saved', async () => {
  const store = createDriverStore(definitions, {acquireDeviceLock: async () => () => {}});
  const device = new DemoDevice();
  device.collections = [{usagePage: 0xffff, featureReports: [{reportId: 0, items: [{reportCount: 64, reportSize: 8}]}]}];
  await store.attach(device);
  try {
    const other = {tracking: store.state.legacy.tracking, hyper: store.state.legacy.hyper};
    store.state.selectedButton = 1;
    store.debounceDraft.value.post = 2.3;
    store.debounceDraft.value.enabled = false;
    store.state.draft.landingProtection = false;
    await nextTick();
    assert.equal(store.dirty.value, true);
    assert.deepEqual({tracking: store.state.legacy.tracking, hyper: store.state.legacy.hyper}, other);
    const draft = store.collectDraft();
    device.saveState = 0x33;
    const expected = store.cloneBase();
    await assert.rejects(store.applySettings(draft, expected), /保存失败/);
    assert.equal(store.state.runtime.save, 3);
    assert.ok(!store.state.message.includes('设置已保存'));
    await store.retrySave();
    assert.equal(store.state.runtime.save, 2);
    assert.equal(store.state.message, '设置已保存，回读核对通过。');
    assert.equal(store.state.draft.landingProtection, false);
    assert.equal(store.state.draft.buttons[1].post, 2.3);
    assert.equal(store.state.draft.buttons[1].enabled, false);
  } finally {
    await store.disconnect();
  }
});
