// LF33 v1 (HyperLuna Rev 54+ & Receiver V6). Packet layout matches lunafury-analysis/port/luna.py.
import {decodeFeatures, HYPERLUNA_VARIANT} from './features.js';
export const VID = 0x373e;
export const PIDS = [0x0032, 0x0033];
export const hex = n => Number(n).toString(16).padStart(2, '0').toUpperCase();
export const toHex = a => Array.from(a, hex).join('');
export const equal = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function packet(command, payload, group = 1, target = 2) {
  if (payload.length > 58 || ![...payload, command, group, target].every(v => Number.isInteger(v) && v >= 0 && v <= 255)) throw Error('无效的 HID 数据');
  const out = new Uint8Array(64);
  out.set([0, 0, target, payload.length, group, command, ...payload]);
  return out;
}
export function normalize(raw) {
  let bytes = raw instanceof DataView ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) : new Uint8Array(raw);
  // Windows Chromium builds prior to kHidGetFeatureReportFix (e.g. Edge 117) return a 64-byte
  // buffer whose byte 0 is the unstripped report ID 0x00 and byte 1 is the status byte (0xA1..0xA3).
  if (bytes[0] === 0 && (bytes.length === 65 || (bytes.length === 64 && [0xa1, 0xa2, 0xa3].includes(bytes[1])))) {
    bytes = bytes.subarray(1);
  }
  if (bytes.length < 6 || bytes[3] > 58 || bytes.length < 6 + bytes[3]) throw Error('HID 响应不完整');
  return bytes.slice(0, 6 + bytes[3]);
}
const echoLength = {1: 1, 2: 17, 6: 3, 7: 2, 8: 2, 9: 10, 12: 1};
const replyMinimum = {0: 17, 1: 27, 2: 27, 6: 13, 7: 13, 8: 20, 9: 20, 10: 18, 11: 18, 12: 11, 18: 18};
export function matches(reply, command, payload, group = 1) {
  if (reply.length < 6 || reply[4] !== group || reply[5] !== command || ![0xa1, 0xa2, 0xa3].includes(reply[0])) return false;
  if (command !== 0x7e) {
    if (reply[2] === 1 && group === 0 && command === 0x85 && reply[0] === 0xa1) {
      const sub = payload.length ? payload[0] : 0;
      if (sub === 0 || sub === 2 || sub === 5) return reply.length >= 62 && reply[6] === 0x41 && reply[7] === 0x46;
      if (sub === 1 || sub === 3) return reply.length >= 36 && reply[6] === 0x4c && reply[7] === 0x51;
      if (sub === 4) return reply.length === 14 && reply[6] === 0x50 && reply[7] === 0x48 && reply[8] === 1;
    }
    if (!(group === 0 && [0x81, 0x83, 0x85].includes(command)) && payload.length && reply[6] !== payload[0]) return false;
    return true;
  }
  // A stock firmware can reject the capability probe without echoing LF33.
  if (payload[3] === 0 && reply[0] === 0xa3 && reply[3] === 0) return true;
  if (!equal(reply.slice(6, 10), payload.slice(0, 4))) return false;
  const op = payload[3], count = echoLength[op] || 0;
  if (count && !equal(reply.slice(10, 10 + count), payload.slice(4, 4 + count))) return false;
  if (reply[0] === 0xa1) {
    if (!replyMinimum[op] || reply.length < replyMinimum[op]) return false;
    if (op === 18 && reply.length !== 18) return false;
  }
  return true;
}
export class RequestTimeout extends Error {
  constructor() { super('设备响应超时。请保持鼠标唤醒，并关闭其他驱动页面后重新读取。'); this.name = 'RequestTimeout'; }
}
function readonly(command, data, group) {
  if (group === 1 && command === 0x7e) return [0, 1, 7, 8, 10, 18].includes(data[3]);
  if (group === 0 && command === 0x85) return data.length === 0 || data[0] === 0 || data[0] === 1 || (data[0] === 4 && data.length === 1);
  return LEGACY_READS.has(`${group}:${command}`) || (group === 0 && command === 0x81);
}
const LEGACY_READS = new Set([
  '1:128', '1:129', '1:130', '1:132', '1:136', '1:137', '1:138', '1:139', '1:147', '1:148',
  '0:131', '0:135', '0:152', '0:159', '2:129'
]);

export class HidTransport {
  constructor(device, {timeout = 2100, interval = 25, log = () => {}} = {}) {
    if (device.vendorId !== VID || !PIDS.includes(device.productId)) throw Error('请选择正常模式的 Luna33 或其接收器');
    this.device = device;
    this.target = device.productId === 0x0032 ? 0 : 2;
    this.timeout = timeout; this.interval = interval; this.log = log;
    this.tail = Promise.resolve(); this.closed = false;
  }
  exchange(command, data, group = 1, target = this.target) {
    const payload = Uint8Array.from(data);
    const job = this.tail.then(() => this.perform(command, payload, group, target));
    this.tail = job.catch(() => {});
    return job;
  }
  async perform(command, payload, group, target = this.target) {
    if (this.closed || !this.device.opened) throw Error('设备已断开，请重新连接');
    const query = readonly(command, payload, group), attempts = query ? 3 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const record = {at: new Date().toISOString(), target, group, command, payload: toHex(payload), readonly: query, attempt: attempt + 1};
      try {
        await this.device.sendFeatureReport(0, packet(command, payload, group, target));
        const deadline = Date.now() + this.timeout;
        while (Date.now() < deadline) {
          await sleep(this.interval);
          if (this.closed) throw Error('设备已断开');
          let reply;
          try { reply = normalize(await this.device.receiveFeatureReport(0)); }
          catch (e) { if (!this.device.opened || e.name === 'NetworkError') throw e; continue; }
          if (reply[2] !== target || !matches(reply, command, payload, group)) continue;
          record.reply = toHex(reply); this.log(record);
          if (reply[0] !== 0xa1) throw Object.assign(Error(`设备拒绝命令（0x${hex(reply[0])}）`), {status: reply[0]});
          return reply;
        }
        throw new RequestTimeout();
      } catch (error) {
        if (!record.reply) { record.error = error.message; this.log(record); }
        if (!(error instanceof RequestTimeout) || !query || attempt === attempts - 1) throw error;
        await sleep(100);
      }
    }
  }
  async close() {
    this.closed = true;
    await this.tail;
    if (this.device.opened) await this.device.close();
  }
}

export const LEGACY = {
  polling: {label: '回报率', group: 1, get: 0x80, set: 0, codes: [8, 4, 2, 1, 16, 32, 64, 128]},
  scan_rate: {label: '按键轮询率', group: 0, get: 0x9f, set: 0x1f, codes: [1, 16, 32, 64, 128]},
  hyper: {label: '竞技模式', group: 1, get: 0x8b, set: 0x0b, codes: [0, 1]},
  tracking: {label: '追踪模式', group: 1, get: 0x93, set: 0x13, codes: [0, 1]},
  lod: {label: 'LOD 高度', group: 1, get: 0x88, set: 8},
  motion_sync: {label: '运动同步', group: 1, get: 0x89, set: 9, codes: [0, 1]},
  angle_snap: {label: '直线修正', group: 1, get: 0x84, set: 4, codes: [0, 1]},
  ripple: {label: '波纹控制', group: 1, get: 0x8a, set: 10, codes: [0, 1]},
  scan_sequence: {label: '闪电扳机', group: 0, get: 0x98, set: 0x18, codes: [0, 1, 2], length: 4}
};
export const RATES = {8: 125, 4: 250, 2: 500, 1: 1000, 16: 1000, 32: 2000, 64: 4000, 128: 8000};
export const TIMING_KEYS = Object.freeze(['pre', 'post', 'plock', 'relock']);
// Hardware indices follow the stock GPIO scanner (back = 3, forward = 4).
export const BUTTONS = Object.freeze([
  {id: 0, label: '左键'}, {id: 1, label: '右键'}, {id: 2, label: '中键'},
  {id: 4, label: '前侧键'}, {id: 3, label: '后侧键'}
].map(Object.freeze));

export function decodeTimings(raw) {
  if (raw.length !== 8) throw Error('消抖参数响应不完整');
  const view = new DataView(Uint8Array.from(raw).buffer);
  return Object.fromEntries(TIMING_KEYS.map((key, i) => [key, view.getUint16(i * 2, true) / 10]));
}
export function encodeTimings(value) {
  const raw = new Uint8Array(8), view = new DataView(raw.buffer);
  TIMING_KEYS.forEach((key, i) => {
    const n = value[key];
    if (!Number.isFinite(n) || n < 0 || n > 100 || Math.abs(n * 10 - Math.round(n * 10)) > 1e-7) {
      throw Error('消抖范围为 0–100 ms，步进 0.1 ms');
    }
    view.setUint16(i * 2, Math.round(n * 10), true);
  });
  return raw;
}

export const LANDING_HOLD_DEFAULT = 28, LANDING_HOLD_MIN = 0, LANDING_HOLD_MAX = 100;
export const AIRBORNE_FLOOR_DEFAULT = 8, AIRBORNE_FLOOR_MIN = 0, AIRBORNE_FLOOR_MAX = 100, AIRBORNE_LOCKOUT_CODE = 255;
export const LANDING_MASK_DEFAULT = 0x03;
export const PHASE_TARGET_DEFAULT = 95, PHASE_TARGET_MIN = 0, PHASE_TARGET_MAX = 124;
export const FRAME_SYNC_DEFAULT_US = 78, FRAME_SYNC_MIN_US = 30, FRAME_SYNC_MAX_US = 93;

export function isValidRawFrameSync(byte) {
  return byte === 2 || (byte >= 0x40 && byte <= 0x7f);
}
export function isValidRawPhaseLock(byte) {
  return byte === 0 || byte === 1 || isValidRawFrameSync(byte) || (byte >= 0x80 && byte <= 0xfc);
}
export function wrapPhaseErrorUs(phaseUs, targetUs) {
  let err = ((phaseUs - targetUs) % 125 + 125) % 125;
  if (err > 62) err -= 125;
  return err;
}

export function parseDecimalInt(raw) {
  if (typeof raw === 'number') return Number.isInteger(raw) ? raw : NaN;
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) return NaN;
  return Number(text);
}
export const equalButtons = (a, b) =>
  Array.isArray(a) && Array.isArray(b) &&
  a.length === HYPERLUNA_VARIANT.buttonCount && b.length === HYPERLUNA_VARIANT.buttonCount &&
  a.every((value, i) => value.enabled === b[i].enabled && TIMING_KEYS.every(key => value[key] === b[i][key]));
export const buttonMask = raw => (raw[5] & 128) ? (raw[5] & 31) : (raw[4] ? 31 : 0);

function isValidRawLandingGuard(raw) {
  const flags = raw[14], hold = raw[15], air = raw[2];
  if (raw[1] > 1 || !isValidRawPhaseLock(raw[3])) return false;
  if (!(flags & 0x02) && (flags & 0x7c)) return false;
  if (!(flags & 0x80)) return hold === 0 && air === 0;
  return hold <= LANDING_HOLD_MAX && (air <= AIRBORNE_FLOOR_MAX || air === AIRBORNE_LOCKOUT_CODE);
}
export function validateRawLandingGuard(raw) {
  if (raw.length !== 16) throw Error('配置长度必须为 16 字节');
  const flags = raw[14], hold = raw[15], air = raw[2];
  if (raw[1] > 1) throw Error('无效的落地平滑减弱设置');
  if (!isValidRawPhaseLock(raw[3])) throw Error('无效的 USB 相位锁设置');
  if (!(flags & 0x02) && (flags & 0x7c)) throw Error('无效的抬鼠复位防误触设置');
  if (!(flags & 0x80)) {
    if (hold !== 0 || air !== 0) throw Error('无效的抬鼠复位防误触设置');
  } else {
    if (hold > LANDING_HOLD_MAX) throw Error('落地锁定时长须为 0–100 ms 的整数');
    if (air > AIRBORNE_FLOOR_MAX && air !== AIRBORNE_LOCKOUT_CODE) throw Error('空中滤波下限须为 0–100 ms 的整数');
  }
}
export function validateRawProfile(raw, fpsCount = 34, revision = null) {
  if (!raw || raw.length !== 16 || !Array.from(raw).every(b => Number.isInteger(b) && b >= 0 && b <= 255)) {
    throw Error('配置长度必须为 16 字节');
  }
  if (raw[0] > fpsCount) throw Error('无效的 FPS 预设');
  if (raw[4] > 1) throw Error('无效的按键开关');
  if (raw[5] !== 0 && (!(raw[5] & 0x80) || (raw[5] & 0x60))) throw Error('无效的按键开关');
  const view = new DataView(Uint8Array.from(raw).buffer);
  for (let i = 0; i < 4; i++) {
    if (view.getUint16(6 + i * 2, true) > 1000) throw Error('消抖范围为 0–100 ms，步进 0.1 ms');
  }
  validateRawLandingGuard(raw);
  if (revision !== null) {
    if (revision < 55 && raw[3] !== 0) throw Error('当前鼠标固件不支持 USB 相位锁设置');
    if (revision < 56 && raw[3] >= 0x80) throw Error('当前鼠标固件不支持自定义目标相位，请升级至 Rev 56 及以上');
    if (revision < 61 && isValidRawFrameSync(raw[3])) throw Error('当前鼠标固件不支持光学帧同步，请升级至 Rev 61 及以上');
  }
}
export function decodeProfile(raw) {
  if (raw.length !== 16) throw Error('配置长度必须为 16 字节');
  const view = new DataView(Uint8Array.from(raw).buffer);
  const flags = raw[14];
  const customMask = Boolean(flags & 0x02);
  const customTiming = Boolean(flags & 0x80);
  const airborneLockout = customTiming && raw[2] === AIRBORNE_LOCKOUT_CODE;
  const frameSync = isValidRawFrameSync(raw[3]);
  const phaseLock = !frameSync && raw[3] !== 1;
  const phaseTargetUs = raw[3] >= 0x80 && raw[3] <= 0xfc ? (raw[3] & 0x7f) : PHASE_TARGET_DEFAULT;
  return {
    fps: raw[0], reducedSmoothing: raw[1] === 1, debounce: raw[4] !== 0,
    pre: view.getUint16(6, true) / 10, post: view.getUint16(8, true) / 10,
    plock: view.getUint16(10, true) / 10, relock: view.getUint16(12, true) / 10,
    landingProtection: !(flags & 1),
    landingMask: customMask ? ((flags >> 2) & 0x1f) : LANDING_MASK_DEFAULT,
    landingHoldMs: customTiming ? raw[15] : LANDING_HOLD_DEFAULT,
    airborneFloorMs: customTiming ? (airborneLockout ? AIRBORNE_FLOOR_DEFAULT : raw[2]) : AIRBORNE_FLOOR_DEFAULT,
    airborneLockout,
    phaseLock,
    phaseTargetUs,
    frameSync,
    ...(frameSync ? {frameSyncRaw: raw[3]} : {})
  };
}
export function encodeProfile(original, value, fpsCount = 34) {
  if (original.length !== 16) throw Error('请先读取鼠标配置');
  if (!Number.isInteger(value.fps) || value.fps < 0 || value.fps > fpsCount) throw Error('无效的 FPS 预设');
  if (value.reducedSmoothing !== undefined && typeof value.reducedSmoothing !== 'boolean') {
    throw Error('无效的落地平滑减弱设置');
  }
  if (
    !Array.isArray(value.buttons) ||
    value.buttons.length !== HYPERLUNA_VARIANT.buttonCount ||
    value.buttons.some(button => typeof button?.enabled !== 'boolean')
  ) {
    throw Error('无效的按键开关');
  }
  if (typeof value.landingProtection !== 'boolean') throw Error('无效的抬鼠复位防误触设置');
  const landingMask = value.landingMask === undefined ? LANDING_MASK_DEFAULT : value.landingMask;
  if (!Number.isInteger(landingMask) || landingMask < 0 || landingMask > 31) throw Error('无效的防误触按键范围');
  const hold = value.landingHoldMs === undefined ? LANDING_HOLD_DEFAULT : value.landingHoldMs;
  if (!Number.isInteger(hold) || hold < LANDING_HOLD_MIN || hold > LANDING_HOLD_MAX) {
    throw Error('落地锁定时长须为 0–100 ms 的整数');
  }
  if (value.airborneLockout !== undefined && typeof value.airborneLockout !== 'boolean') {
    throw Error('无效的抬鼠复位防误触设置');
  }
  const lockout = Boolean(value.airborneLockout);
  const floor = value.airborneFloorMs === undefined ? AIRBORNE_FLOOR_DEFAULT : value.airborneFloorMs;
  if (!lockout && (!Number.isInteger(floor) || floor < AIRBORNE_FLOOR_MIN || floor > AIRBORNE_FLOOR_MAX)) {
    throw Error('空中滤波下限须为 0–100 ms 的整数');
  }
  if (value.phaseLock !== undefined && typeof value.phaseLock !== 'boolean') {
    throw Error('无效的 USB 相位锁设置');
  }
  if (value.frameSync !== undefined && typeof value.frameSync !== 'boolean') {
    throw Error('无效的光学帧同步设置');
  }
  const frameSync = Boolean(value.frameSync);
  const phaseLock = value.phaseLock === undefined ? !frameSync : value.phaseLock;
  if (frameSync && phaseLock) {
    throw Error('USB 相位锁与光学帧同步互斥，无法同时开启');
  }
  const phaseTargetUs = value.phaseTargetUs === undefined ? PHASE_TARGET_DEFAULT : value.phaseTargetUs;
  if (phaseLock && (!Number.isInteger(phaseTargetUs) || phaseTargetUs < PHASE_TARGET_MIN || phaseTargetUs > PHASE_TARGET_MAX)) {
    throw Error('目标相位须为 0–124 µs 的整数');
  }

  const raw = Uint8Array.from(original), view = new DataView(raw.buffer);
  raw[0] = value.fps;
  raw[1] = Number(Boolean(value.reducedSmoothing));

  const origPhaseValid = isValidRawPhaseLock(original[3]);
  const prevPhase = origPhaseValid ? decodeProfile(original) : null;
  if (frameSync) {
    if (value.frameSyncRaw !== undefined &&
        (!Number.isInteger(value.frameSyncRaw) || !isValidRawFrameSync(value.frameSyncRaw))) {
      throw Error('无效的 USB 相位锁设置');
    }
    raw[3] = value.frameSyncRaw ?? (isValidRawFrameSync(original[3]) ? original[3] : 2);
  } else if (!phaseLock) {
    raw[3] = 1;
  } else if (origPhaseValid && prevPhase.phaseLock === true && phaseTargetUs === prevPhase.phaseTargetUs) {
    raw[3] = original[3];
  } else {
    raw[3] = phaseTargetUs === PHASE_TARGET_DEFAULT ? 0 : (0x80 | phaseTargetUs);
  }

  const btnMask = value.buttons.reduce((bits, button, key) => bits | (Number(button.enabled) << key), 0);
  raw[4] = Number(btnMask !== 0);
  raw[5] = 128 | btnMask;

  const origValid = isValidRawLandingGuard(original);
  const prev = origValid ? decodeProfile(original) : null;
  const maskUnchanged = origValid && landingMask === prev.landingMask;
  const timingUnchanged = origValid && hold === prev.landingHoldMs && lockout === prev.airborneLockout
    && (lockout || floor === prev.airborneFloorMs);
  const maskBits = maskUnchanged
    ? (original[14] & 0x7e)
    : (landingMask !== LANDING_MASK_DEFAULT ? (0x02 | (landingMask << 2)) : 0);
  let timingBit, outHold, outAir;
  if (timingUnchanged) {
    timingBit = original[14] & 0x80;
    outHold = original[15];
    outAir = original[2];
  } else {
    const useCustomTiming = lockout || hold !== LANDING_HOLD_DEFAULT || floor !== AIRBORNE_FLOOR_DEFAULT;
    timingBit = useCustomTiming ? 0x80 : 0;
    outHold = useCustomTiming ? hold : 0;
    outAir = useCustomTiming ? (lockout ? AIRBORNE_LOCKOUT_CODE : floor) : 0;
  }
  raw[14] = Number(!value.landingProtection) | maskBits | timingBit;
  raw[15] = outHold;
  raw[2] = outAir;

  TIMING_KEYS.forEach((key, i) => {
    const n = value[key];
    if (!Number.isFinite(n) || n < 0 || n > 100 || Math.abs(n * 10 - Math.round(n * 10)) > 1e-7) {
      throw Error('消抖范围为 0–100 ms，步进 0.1 ms');
    }
    view.setUint16(6 + i * 2, Math.round(n * 10), true);
  });
  return raw;
}

export function validateLegacy(values, target = 2, {basePolling = null} = {}) {
  for (const [key, spec] of Object.entries(LEGACY)) {
    const v = values[key];
    if (!Number.isInteger(v) || v < 0 || v > 255 || (spec.codes && !spec.codes.includes(v))) throw Error(`${spec.label}的值无效`);
  }
  if (target === 0 && RATES[values.polling] > 1000 && (basePolling === null || values.polling !== basePolling)) {
    throw Error('有线回报率最高为 1000 Hz，请连接无线接收器后设置');
  }
}
export const DPI_MIN = 50, DPI_MAX = 30000, DPI_STEP = 50, DPI_MAX_STAGES = 6;
export const DEFAULT_DPI_COLORS = Object.freeze(['#c83b2b', '#1342d6', '#0e8a5c', '#6d3fc0', '#c4760a', '#3d5a73']);
export const SLEEP_PRESETS_SECONDS = Object.freeze([0, 60, 180, 300, 600, 1800]);
export const ANGLE_TUNE_MIN = -30, ANGLE_TUNE_MAX = 30;
export function validateDpiStages(stages, activeStage) {
  if (!Array.isArray(stages) || stages.length < 1 || stages.length > DPI_MAX_STAGES) throw Error(`DPI 档位数量需为 1–${DPI_MAX_STAGES}`);
  if (!Number.isInteger(activeStage) || activeStage < 1 || activeStage > stages.length) throw Error('当前 DPI 档位无效');
  for (const stage of stages) {
    for (const axis of [stage?.x, stage?.y]) {
      if (!Number.isInteger(axis) || axis < DPI_MIN || axis > DPI_MAX || axis % DPI_STEP !== 0) {
        throw Error(`DPI 范围为 ${DPI_MIN}–${DPI_MAX}，步进 ${DPI_STEP}`);
      }
    }
  }
}
export function validateSleepSeconds(seconds) {
  if (!Number.isInteger(seconds) || (seconds !== 0 && (seconds < 60 || seconds > 3600))) {
    throw Error('休眠时间无效');
  }
}
export function validateAngleTune(degrees) {
  if (!Number.isInteger(degrees) || degrees < ANGLE_TUNE_MIN || degrees > ANGLE_TUNE_MAX) {
    throw Error(`角度微调范围为 ${ANGLE_TUNE_MIN}° 至 +${ANGLE_TUNE_MAX}°`);
  }
}
export function equalDpiStages(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
    a.every((stage, i) => stage.x === b[i].x && stage.y === b[i].y);
}
export function registerAddress(page, reg) {
  if (!Number.isInteger(page) || page < 0 || page > 255 || !Number.isInteger(reg) || reg < 0 || reg >= 127) throw Error('页地址需为 00–FF，寄存器地址需为 00–7E');
  return `${hex(page)}:${hex(reg)}`;
}
export function decodeReceiverAfh(reply) {
  const bytes = reply instanceof Uint8Array ? reply : Uint8Array.from(reply);
  if (bytes.length < 62 || bytes[6] !== 0x41 || bytes[7] !== 0x46 || bytes[8] !== 1) {
    throw Error('无效的接收器频谱遥测响应');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rawFlags = bytes[9];
  const chTable = Array.from({length: 5}, (_, i) => 2400 + bytes[10 + i]);
  const searchCh = [2400 + bytes[15], 2400 + bytes[16]];
  const activeCh = 2400 + bytes[17];
  const chIdx = bytes[18];
  const lastPasses = bytes[19];
  const scanCount = view.getUint16(20, true);
  const hopCount = view.getUint16(22, true);
  const spectrum = Array.from({length: 38}, (_, i) => ({mhz: 2404 + 2 * i, dbm: -bytes[24 + i]}));
  return {
    version: bytes[8],
    flags: {
      raw: rawFlags,
      scanValid: Boolean(rawFlags & 1),
      hwTimeout: Boolean(rawFlags & 2),
      lastWasQuick: Boolean(rawFlags & 4),
      manualScan: Boolean(rawFlags & 8),
      v4Capable: Boolean(rawFlags & 16),
      linkActive: Boolean(rawFlags & 32),
      manualPin: Boolean(rawFlags & 64)
    },
    linkActive: Boolean(rawFlags & 32),
    chTable, searchCh, activeCh, chIdx, lastPasses, scanCount, hopCount, spectrum
  };
}
export function decodeReceiverLinkQuality(reply) {
  const bytes = reply instanceof Uint8Array ? reply : Uint8Array.from(reply);
  if (bytes.length < 36 || bytes[6] !== 0x4c || bytes[7] !== 0x51 || bytes[8] !== 1) {
    throw Error('无效的接收器链路质量响应');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const wireFlags = bytes[9];
  const activeCh = 2400 + bytes[10];
  const chIdx = bytes[11];
  const lastPasses = bytes[13];
  const scanCount = view.getUint16(14, true);
  const hopCount = view.getUint16(16, true);
  const crcErrCount = view.getUint16(20, true);
  const rxOkCount = view.getUint32(22, true);
  const emaQ4 = view.getUint16(26, true);
  const lastRaw = bytes[28];
  const bestRaw = bytes[29];
  const worstRaw = bytes[30];
  const slotDbm = Array.from({length: 5}, (_, i) => (bytes[31 + i] ? -bytes[31 + i] : null));
  return {
    version: bytes[8],
    flags: {
      raw: wireFlags,
      scanValid: Boolean(wireFlags & 1),
      hwTimeout: Boolean(wireFlags & 2),
      lastWasQuick: Boolean(wireFlags & 4),
      manualScan: Boolean(wireFlags & 8),
      v4Capable: Boolean(wireFlags & 16),
      linkActive: Boolean(wireFlags & 32),
      manualPin: Boolean(wireFlags & 64)
    },
    linkActive: Boolean(wireFlags & 32),
    activeCh,
    chIdx,
    lastPasses,
    scanCount,
    hopCount,
    crcErrCount,
    rxOkCount,
    emaQ4,
    emaDbm: emaQ4 ? -Number((emaQ4 / 16).toFixed(1)) : null,
    lastDbm: lastRaw ? -lastRaw : null,
    bestDbm: bestRaw ? -bestRaw : null,
    worstDbm: worstRaw ? -worstRaw : null,
    slotDbm
  };
}
export function decodeReceiverPhaseSync(reply) {
  const bytes = reply instanceof Uint8Array ? reply : Uint8Array.from(reply);
  if (
    bytes.length !== 14 || bytes[6] !== 0x50 || bytes[7] !== 0x48 || bytes[8] !== 1 ||
    bytes[9] > 1 || bytes[10] > PHASE_TARGET_MAX ||
    (bytes[12] > PHASE_TARGET_MAX && bytes[12] !== 0xff)
  ) {
    throw Error('无效的接收器相位同步响应');
  }
  const lastErrUs = bytes[11] > 127 ? bytes[11] - 256 : bytes[11];
  if (lastErrUs < -62 || lastErrUs > 62) {
    throw Error('无效的接收器相位同步响应');
  }
  return {
    version: bytes[8],
    usbHsLocked: bytes[9] === 1,
    targetPhaseUs: bytes[10],
    lastErrUs,
    lastPhaseUs: bytes[12] <= PHASE_TARGET_MAX ? bytes[12] : null,
    phaseAckCount: bytes[13]
  };
}
export function decodeMousePhaseTelemetry(reply) {
  const bytes = reply instanceof Uint8Array ? reply : Uint8Array.from(reply);
  if (
    bytes.length !== 18 ||
    bytes[6] !== 0x4c || bytes[7] !== 0x46 || bytes[8] !== 1 || bytes[9] !== 0x12 ||
    bytes[10] !== 1 || bytes[12] > 240 || bytes[14] > 1 ||
    bytes[16] < 1 || bytes[16] > 4 || !isValidRawPhaseLock(bytes[15])
  ) {
    throw Error('无效的鼠标相位锁状态响应');
  }
  const slewRemUs = bytes[11] > 127 ? bytes[11] - 256 : bytes[11];
  const lockTtlTicks = bytes[12];
  const lastErrUs = bytes[13] > 127 ? bytes[13] - 256 : bytes[13];
  if (slewRemUs < -31 || slewRemUs > 31 || lastErrUs < -62 || lastErrUs > 62) {
    throw Error('无效的鼠标相位锁状态响应');
  }
  const phaseLocked = bytes[14] === 1 && lockTtlTicks > 0;
  const activeRaw3 = bytes[15];
  const activeFrameSync = isValidRawFrameSync(activeRaw3);
  const activeEnabled = activeRaw3 !== 1;
  const activeTargetUs = activeRaw3 >= 0x80 && activeRaw3 <= 0xfc ? (activeRaw3 & 0x7f) : PHASE_TARGET_DEFAULT;
  return {
    version: bytes[10],
    slewRemUs,
    lockTtlTicks,
    lastErrUs,
    phaseLocked,
    activeRaw3,
    activeFrameSync,
    activeEnabled,
    activeTargetUs,
    activeSlot: bytes[16],
    acceptedSeq: bytes[17]
  };
}
export function decodeMouseFrameSyncTelemetry(reply) {
  const bytes = reply instanceof Uint8Array ? reply : Uint8Array.from(reply);
  if (
    bytes.length !== 18 ||
    bytes[6] !== 0x4c || bytes[7] !== 0x46 || bytes[8] !== 1 || bytes[9] !== 0x12 ||
    bytes[10] !== 1 || bytes[11] > 1 ||
    (bytes[12] !== 0 && (bytes[12] < FRAME_SYNC_MIN_US || bytes[12] > FRAME_SYNC_MAX_US))
  ) {
    throw Error('无效的鼠标光学帧同步状态响应');
  }
  const armCount = bytes[15] | (bytes[16] << 8);
  return {
    version: bytes[10],
    active: bytes[11] === 1,
    tSyncUs: bytes[12] || FRAME_SYNC_DEFAULT_US,
    savedReg42: bytes[13],
    skipCount: bytes[14],
    armCount,
    enterCount: bytes[17]
  };
}

export class LunaClient {
  constructor(transport, definitions) { this.transport = transport; this.definitions = definitions; }
  extension(op, ...data) { return this.transport.exchange(0x7e, [0x4c, 0x46, 1, op, ...data]); }
  async version() {
    const reply = await this.transport.exchange(0x81, new Array(16).fill(0), 0);
    if (reply.length < 10) throw Error('固件版本响应不完整');
    return Array.from(reply.slice(6, 10)).join('.');
  }
  async info() {
    const r = await this.extension(0);
    if (String.fromCharCode(...r.slice(10, 14)) !== 'LF33' || r[14] !== 1 || r[15] !== this.definitions.fps_presets.length || r[16] !== this.definitions.counters.length) {
      throw Error('未识别到兼容的 LF33 v1 固件');
    }
    this.features = decodeFeatures(r);
    return {magic: 'LF33', protocol: r[14], fpsCount: r[15], counterCount: r[16], features: this.features};
  }
  decodeStatus(r) {
    const view = new DataView(r.buffer, r.byteOffset, r.byteLength);
    const result = {save: r[10] & 15, attempts: r[10] >>> 4, clockPaused: Boolean(r[12]), saveError: r[13], invalidAges: view.getUint32(14, true)};
    if (result.save > 3 || result.attempts > 3 || r[11] !== 0 || r[12] > 1) throw Error('无效的固件状态响应');
    return result;
  }
  async runtimeStatus() {
    return this.decodeStatus(await this.extension(10, 0));
  }
  async waitForSave({timeout = 10000, interval = 100, onStatus = () => {}} = {}) {
    const deadline = Date.now() + timeout;
    do {
      const status = await this.runtimeStatus(); onStatus(status);
      if (status.save === 0 || status.save === 2) return status;
      if (status.save === 3 && status.attempts >= 3) throw Error('保存失败，当前参数尚未写入存储；请重试保存');
      if (Date.now() >= deadline) break;
      await sleep(interval);
    } while (true);
    throw Error('保存尚未确认，请重新读取状态');
  }
  async retrySave(options) {
    // Mutations are sent once. If the reply is lost, inspect state instead of
    // replaying a flash request whose outcome is unknown.
    try { await this.extension(11, 0); } catch (error) { if (!(error instanceof RequestTimeout)) throw error; }
    return this.waitForSave(options);
  }
  slot(slot) { if (!Number.isInteger(slot) || slot < 1 || slot > 4) throw Error('配置槽必须为 1–4'); }
  async activeProfile() {
    const r = await this.transport.exchange(0x85, [0], 0); this.slot(r[6]); return r[6];
  }
  async getProfile(slot) { this.slot(slot); return (await this.extension(1, slot)).slice(11, 27); }
  async battery() {
    try {
      const r = await this.transport.exchange(0x83, [0, 0], 0);
      if (r.length >= 8 && r[6] <= 1 && r[7] <= 100) return {charging: r[6] === 1, percent: r[7]};
    } catch (error) {
      if (![0xa2, 0xa3].includes(error.status) && !(error instanceof RequestTimeout)) throw error;
    }
    return null;
  }
  async receiverAfh() {
    if (this.transport.target !== 2) return null;
    try {
      const afh = decodeReceiverAfh(await this.transport.exchange(0x85, [], 0, 1));
      return afh.flags.v4Capable ? afh : null;
    } catch (error) {
      if ([0xa2, 0xa3].includes(error.status) || error instanceof RequestTimeout) return null;
      throw error;
    }
  }
  async receiverLinkQuality() {
    if (this.transport.target !== 2) return null;
    try {
      return decodeReceiverLinkQuality(await this.transport.exchange(0x85, [1], 0, 1));
    } catch (error) {
      if ([0xa2, 0xa3].includes(error.status) || error instanceof RequestTimeout) return null;
      throw error;
    }
  }
  async receiverPhaseSync({throwOnTimeout = false} = {}) {
    if (this.transport.target !== 2) return null;
    try {
      return decodeReceiverPhaseSync(await this.transport.exchange(0x85, [4], 0, 1));
    } catch (error) {
      if ([0xa2, 0xa3].includes(error.status)) return null;
      if (!throwOnTimeout && error instanceof RequestTimeout) return null;
      throw error;
    }
  }
  async mousePhaseTelemetry({throwOnTimeout = false} = {}) {
    try {
      return decodeMousePhaseTelemetry(await this.extension(0x12, 0));
    } catch (error) {
      if ([0xa2, 0xa3].includes(error.status)) return null;
      if (!throwOnTimeout && error instanceof RequestTimeout) return null;
      throw error;
    }
  }
  async mouseFrameSyncTelemetry({throwOnTimeout = false} = {}) {
    try {
      return decodeMouseFrameSyncTelemetry(await this.extension(0x12, 1));
    } catch (error) {
      if ([0xa2, 0xa3].includes(error.status)) return null;
      if (!throwOnTimeout && error instanceof RequestTimeout) return null;
      throw error;
    }
  }
  async rescanReceiverAfh() {
    if (this.transport.target !== 2) throw Error('当前为有线 USB，请连接 2.4G 接收器。');
    try {
      return decodeReceiverAfh(await this.transport.exchange(0x85, [2], 0, 1));
    } catch (error) {
      if (error.status === 0xa2) throw Error('硬件扫频超时，已保留原频谱与无线连接，请稍后重试');
      if (error.status === 0xa3) throw Error('当前接收器不支持 2.4G 频谱遥测');
      throw error;
    }
  }
  async resetReceiverLinkCounters() {
    if (this.transport.target !== 2) throw Error('当前为有线 USB，请连接 2.4G 接收器。');
    try {
      return decodeReceiverLinkQuality(await this.transport.exchange(0x85, [3], 0, 1));
    } catch (error) {
      if (error.status === 0xa3) throw Error('当前接收器不支持 2.4G 频谱遥测');
      throw error;
    }
  }
  async pinReceiverChannel(mhz, mode = 0) {
    if (this.transport.target !== 2) throw Error('当前为有线 USB，请连接 2.4G 接收器。');
    if (!Number.isInteger(mhz) || mhz < 2404 || mhz > 2478 || (mhz & 1) !== 0) {
      throw Error('目标信道须为 2404–2478 MHz 内的偶数频点');
    }
    if (mode !== 0 && mode !== 1) {
      throw Error('信道切换模式须为 0（主频）或 1（单频锁定）');
    }
    try {
      return decodeReceiverAfh(await this.transport.exchange(0x85, [5, mhz - 2400, mode], 0, 1));
    } catch (error) {
      if (error.status === 0xa3) {
        const err = Error('当前接收器不支持手动指定信道（请升级至最新 HyperLuna 接收器固件，或等待配对结束）');
        err.status = 0xa3;
        throw err;
      }
      throw error;
    }
  }
  async requestMouseQuietWindow(durationMs = 500) {
    const units = Math.round(Number(durationMs) / 10);
    if (!Number.isInteger(units) || units < 5 || units > 50) throw Error('静默窗口须为 50–500 ms');
    const r = await this.extension(12, units);
    return r[10] * 10;
  }
  async getDpi(slot) {
    this.slot(slot);
    const dpi = await this.transport.exchange(0x81, [slot, DPI_MAX_STAGES, 0, 0, 0, 0, 0, 0, 0, 0], 1);
    if (dpi.length < 12 || dpi[6] !== slot) throw Error('DPI 响应不完整');
    const count = Math.max(1, Math.min(DPI_MAX_STAGES, dpi[7] || 1));
    let activeStage = 1;
    try {
      const act = await this.transport.exchange(0x82, [slot, 0], 1);
      if (act.length >= 8 && act[6] === slot && act[7] >= 1 && act[7] <= count) activeStage = act[7];
    } catch (error) {
      if (![0xa2, 0xa3].includes(error.status)) throw error;
    }
    const colors = [...DEFAULT_DPI_COLORS];
    try {
      const c = await this.transport.exchange(0x81, [slot, ...new Array(18).fill(0)], 2);
      if (c.length >= 7 + count * 3 && c[6] === slot) {
        for (let i = 0; i < count; i++) {
          const r = c[7 + i * 3], g = c[8 + i * 3], b = c[9 + i * 3];
          colors[i] = `#${hex(r)}${hex(g)}${hex(b)}`;
        }
      }
    } catch (error) {
      if (![0xa2, 0xa3].includes(error.status)) throw error;
    }
    const stages = [];
    for (let i = 0; i < count; i++) {
      const o = 8 + i * 4;
      if (o + 3 >= dpi.length) break;
      stages.push({x: (dpi[o] << 8) | dpi[o + 1], y: (dpi[o + 2] << 8) | dpi[o + 3], color: colors[i]});
    }
    if (!stages.length) throw Error('DPI 响应不完整');
    if (activeStage > stages.length) activeStage = 1;
    return {stages, activeStage};
  }
  async putDpi(slot, stages, activeStage) {
    this.slot(slot);
    validateDpiStages(stages, activeStage);
    const bytes = [];
    for (const stage of stages) {
      bytes.push((stage.x >> 8) & 255, stage.x & 255, (stage.y >> 8) & 255, stage.y & 255);
    }
    while (bytes.length < 24) bytes.push(0);
    try { await this.transport.exchange(0x01, [slot, stages.length, ...bytes], 1); } catch (e) { if (!(e instanceof RequestTimeout)) throw e; }
    try { await this.transport.exchange(0x02, [slot, activeStage], 1); } catch (e) { if (!(e instanceof RequestTimeout)) throw e; }
    await sleep(350);
    const readback = await this.getDpi(slot);
    if (readback.activeStage !== activeStage || !equalDpiStages(readback.stages, stages)) {
      throw Error('DPI 写入后的回读不一致，请重新读取');
    }
    return readback;
  }
  async getSleepSeconds(slot) {
    this.slot(slot);
    try {
      const r = await this.transport.exchange(0x87, [slot, 0, 0], 0);
      if (r.length >= 9 && r[6] === slot) {
        const raw = (r[7] << 8) | r[8];
        return raw === 65535 ? 0 : raw;
      }
    } catch (error) {
      if (![0xa2, 0xa3].includes(error.status)) throw error;
    }
    return null;
  }
  async putSleepSeconds(slot, seconds) {
    this.slot(slot);
    validateSleepSeconds(seconds);
    const wire = seconds === 0 ? 65535 : seconds;
    try { await this.transport.exchange(0x07, [slot, (wire >> 8) & 255, wire & 255], 0); } catch (e) { if (!(e instanceof RequestTimeout)) throw e; }
    await sleep(350);
    const readback = await this.getSleepSeconds(slot);
    if (readback !== seconds) throw Error('休眠时间写入后的回读不一致，请重新读取');
    return readback;
  }
  async getAngleTune(slot) {
    this.slot(slot);
    try {
      const r = await this.transport.exchange(0x94, [slot, 0], 1);
      if (r.length >= 8 && r[6] === slot) {
        const deg = r[7] > 127 ? r[7] - 256 : r[7];
        if (deg >= ANGLE_TUNE_MIN && deg <= ANGLE_TUNE_MAX) return deg;
      }
    } catch (error) {
      if (![0xa2, 0xa3].includes(error.status)) throw error;
    }
    return null;
  }
  async putAngleTune(slot, degrees) {
    this.slot(slot);
    validateAngleTune(degrees);
    const wire = degrees >= 0 ? degrees : (256 + degrees) & 255;
    try { await this.transport.exchange(0x14, [slot, wire], 1); } catch (e) { if (!(e instanceof RequestTimeout)) throw e; }
    await sleep(350);
    const readback = await this.getAngleTune(slot);
    if (readback !== degrees) throw Error('角度微调写入后的回读不一致，请重新读取');
    return readback;
  }
  async getLegacy(slot) {
    this.slot(slot); const out = {};
    for (const [key, spec] of Object.entries(LEGACY)) {
      const data = new Array(spec.length || 2).fill(0); data[0] = slot;
      const r = await this.transport.exchange(spec.get, data, spec.group);
      if (r.length < 8 || r[6] !== slot) throw Error(`${spec.label}响应无效`);
      out[key] = r[7];
    }
    const dpi = await this.getDpi(slot);
    const current = dpi.stages[dpi.activeStage - 1] || dpi.stages[0];
    out.dpiX = current.x; out.dpiY = current.y;
    out.dpiStages = dpi.stages; out.dpiActiveStage = dpi.activeStage;
    out.sleepSeconds = await this.getSleepSeconds(slot);
    out.angleTune = await this.getAngleTune(slot);
    return out;
  }
  async read(slot) {
    this.slot(slot);
    const raw = Array.from(await this.getProfile(slot));
    const legacy = await this.getLegacy(slot);
    const active = await this.activeProfile();
    const mask = buttonMask(raw);
    const buttons = [];
    for (let key = 0; key < HYPERLUNA_VARIANT.buttonCount; key++) {
      const times = await this.getButtonTimings(slot, key);
      times.enabled = Boolean(mask & (1 << key));
      buttons.push(times);
    }
    return {slot, raw, legacy, active, buttons, at: new Date().toISOString()};
  }
  button(slot, key) {
    this.slot(slot);
    if (!Number.isInteger(key) || key < 0 || key >= HYPERLUNA_VARIANT.buttonCount) throw Error('无效的按键编号');
  }
  async getButtonTimings(slot, key) {
    this.button(slot, key);
    return decodeTimings((await this.extension(8, slot, key)).slice(12, 20));
  }
  async putButtonTimings(slot, key, value) {
    this.button(slot, key); const raw = encodeTimings(value); let timeout = false;
    try { await this.extension(9, slot, key, ...raw); } catch (error) { if (!(error instanceof RequestTimeout)) throw error; timeout = true; }
    await sleep(350);
    if (!equal(encodeTimings(await this.getButtonTimings(slot, key)), raw)) throw Error('按键消抖回读不一致，请重新读取');
    return {timeout, verified: true};
  }
  async putProfile(slot, raw) {
    this.slot(slot);
    // Validate the actual raw bytes before sending so malformed fields never reach the transport.
    validateRawProfile(raw, this.definitions.fps_presets.length, this.features?.implementationRevision ?? null);
    let timeout = false;
    try { await this.extension(2, slot, ...raw); } catch (e) { if (!(e instanceof RequestTimeout)) throw e; timeout = true; }
    await sleep(350);
    if (!equal(await this.getProfile(slot), raw)) throw Error('扩展配置回读不一致；写入结果未确认，请重新读取');
    return {timeout, verified: true};
  }
  async putLegacy(slot, key, value) {
    this.slot(slot); const spec = LEGACY[key];
    if (!spec || !Number.isInteger(value) || value < 0 || value > 255 || (spec.codes && !spec.codes.includes(value))) throw Error('无效的官方设置');
    const data = new Array(spec.length || 2).fill(0); data[0] = slot; data[1] = value;
    try { await this.transport.exchange(spec.set, data, spec.group); } catch (e) { if (!(e instanceof RequestTimeout)) throw e; }
    await sleep(350);
    const query = new Array(spec.length || 2).fill(0); query[0] = slot;
    const r = await this.transport.exchange(spec.get, query, spec.group);
    if (r[7] !== value) throw Error(`${spec.label}写入后的回读不一致，请重新读取`);
  }
  async peek(page, reg, {retries = 9, retryDelayMs = 12} = {}) {
    registerAddress(page, reg);
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return (await this.extension(7, page, reg))[12];
      } catch (error) {
        if (error?.status !== 0xa2) throw error;
        if (attempt === retries) {
          throw Object.assign(Error('传感器正忙或处于休眠态，请轻移鼠标唤醒后重试'), {status: 0xa2});
        }
        await sleep(retryDelayMs + attempt * 4);
      }
    }
  }
  async poke(page, reg, value) {
    registerAddress(page, reg);
    if (!Number.isInteger(value) || value < 0 || value > 255) throw Error('寄存器值需为 00–FF');
    try { await this.extension(6, page, reg, value); } catch (e) { if (!(e instanceof RequestTimeout)) throw e; }
    const readback = await this.peek(page, reg);
    if (readback !== value) throw Error(`寄存器回读为 ${hex(readback)}，与写入值不一致`);
    return readback;
  }
}
