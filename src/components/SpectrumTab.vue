<script setup>
import {computed, ref, watch, onMounted, onBeforeUnmount} from 'vue';

const props = defineProps({
  store: {type: Object, required: true}
});

const autoPoll = ref(false);
const hoveredMhz = ref(null);
const manualSelectEnabled = ref(false);
const selectedMhz = ref(null);
const lockSingleChannel = ref(false);
let pollTimer = null;

const afh = computed(() => props.store.state.receiverAfh);
const lq = computed(() => props.store.state.receiverLq);
const isWireless = computed(() => props.store.state.transportTarget === 2);
const hasAfh = computed(() => Boolean(isWireless.value && afh.value));
const scanValid = computed(() => Boolean(afh.value?.flags?.scanValid));
const isStale = computed(() => Boolean(props.store.state.receiverAfhStale));
const genAligned = computed(() => !lq.value || !afh.value || lq.value.scanCount === afh.value.scanCount);
const isLinked = computed(() => (lq.value ? Boolean(lq.value.linkActive) : Boolean(afh.value?.linkActive)));
const isManualPin = computed(() => Boolean(afh.value?.flags?.manualPin));
const isSingleLocked = computed(() => {
  const table = afh.value?.chTable;
  return Boolean(isManualPin.value && Array.isArray(table) && table.length === 5 && table.every(ch => ch === table[0]));
});
const rfMode = computed(() => (
  isSingleLocked.value ? 'locked' : isManualPin.value ? 'manual' : 'afh'
));
const rfModeTag = computed(() => (
  rfMode.value === 'locked' ? 'LOCKED' : rfMode.value === 'manual' ? 'MANUAL' : 'AFH'
));
const rfStatusClass = computed(() => {
  if (rfMode.value === 'locked') return 'danger';
  if (rfMode.value === 'manual') return 'warn';
  return isLinked.value ? 'live' : 'muted';
});

function clearSelection() {
  selectedMhz.value = null;
  lockSingleChannel.value = false;
}

function toggleManualSelect() {
  if (!hasAfh.value || !scanValid.value || props.store.state.receiverPinUnsupported) return;
  manualSelectEnabled.value = !manualSelectEnabled.value;
  if (!manualSelectEnabled.value) clearSelection();
}

function selectMhz(mhz) {
  if (!manualSelectEnabled.value || !hasAfh.value || !scanValid.value || props.store.state.receiverPinUnsupported) return;
  if (selectedMhz.value === mhz) {
    clearSelection();
  } else {
    selectedMhz.value = mhz;
  }
}

function onKeydown(event) {
  if (event.key === 'Escape' && selectedMhz.value !== null) {
    clearSelection();
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown);
});

function stopAuto() {
  autoPoll.value = false;
  clearInterval(pollTimer);
  pollTimer = null;
}

function toggleAuto() {
  if (autoPoll.value) {
    stopAuto();
    return;
  }
  if (!hasAfh.value) return;
  autoPoll.value = true;
  props.store.readReceiverLinkQuality({silent: true});
  pollTimer = setInterval(() => {
    if (!props.store.state.connected || !hasAfh.value) {
      stopAuto();
      return;
    }
    props.store.readReceiverLinkQuality({silent: true});
  }, 1000);
}

watch(
  () => [props.store.state.connected, props.store.state.transportTarget],
  ([conn, target]) => {
    if (!conn || target !== 2) {
      stopAuto();
      manualSelectEnabled.value = false;
      clearSelection();
    }
  }
);

watch(
  () => props.store.state.receiverPinUnsupported,
  unsupported => {
    if (unsupported) {
      manualSelectEnabled.value = false;
      clearSelection();
    }
  }
);

watch(
  () => afh.value?.scanCount,
  (next, prev) => {
    if (prev !== undefined && next !== prev) clearSelection();
  }
);

onBeforeUnmount(() => {
  stopAuto();
  window.removeEventListener('keydown', onKeydown);
});

const scoreByMhz = computed(() => {
  const map = new Map();
  if (!scanValid.value) return map;
  for (const row of afh.value?.spectrum || []) map.set(row.mhz, row.dbm);
  return map;
});

const floorAndPeak = computed(() => {
  if (!scanValid.value) return {floor: null, peak: null};
  const list = afh.value?.spectrum || [];
  if (!list.length) return {floor: null, peak: null};
  let floor = list[0].dbm;
  let peak = list[0].dbm;
  for (const row of list) {
    if (row.dbm < floor) floor = row.dbm;
    if (row.dbm > peak) peak = row.dbm;
  }
  return {floor, peak};
});

const activeSlotIdx = computed(() => {
  if (!isLinked.value || !genAligned.value || !afh.value) return null;
  const idx = lq.value ? lq.value.chIdx : afh.value.chIdx;
  return Number.isInteger(idx) && idx >= 0 && idx < 5 ? idx : null;
});

const activeLinkDbm = computed(() => {
  if (!hasAfh.value || !lq.value || !isLinked.value || activeSlotIdx.value === null) return null;
  const v = lq.value.slotDbm?.[activeSlotIdx.value];
  return v !== null && v !== undefined ? v : null;
});

const activeSnrDb = computed(() => {
  if (!isLinked.value || !scanValid.value || !genAligned.value || activeLinkDbm.value === null || !afh.value) return null;
  const noise = scoreByMhz.value.get(afh.value.activeCh);
  if (noise === undefined) return null;
  return Math.round(activeLinkDbm.value - noise);
});

function formatDbm(v) {
  if (v === null || v === undefined) return '—';
  return `${Number.isInteger(v) ? v : v.toFixed(1)} dBm`;
}

function formatSignedDb(v) {
  if (v === null || v === undefined) return '—';
  return `${v >= 0 ? '+' : ''}${v} dB`;
}

const crcSummary = computed(() => {
  if (!hasAfh.value || !lq.value) return {text: '—', warn: false};
  const err = lq.value.crcErrCount || 0;
  if (autoPoll.value) {
    const deltaPct = props.store.state.receiverLqCrcRatePct;
    if (deltaPct === null || deltaPct === undefined) {
      return {text: `${err} (${props.store.t('无样本')})`, warn: false};
    }
    if (!err && deltaPct === 0) return {text: '0 (0.00%)', warn: false};
    return {
      text: `${err} (${deltaPct > 0 && deltaPct < 0.01 ? '<0.01' : deltaPct.toFixed(2)}%)`,
      warn: deltaPct >= 1
    };
  }
  const total = err + (lq.value.rxOkCount || 0);
  if (!total) return {text: `${err} (${props.store.t('无样本')})`, warn: false};
  if (!err) return {text: '0', warn: false};
  const pct = (err / total) * 100;
  return {
    text: `${err} (${pct < 0.01 ? '<0.01' : pct.toFixed(2)}%)`,
    warn: pct >= 1
  };
});

function formatCompactCount(n) {
  if (n === null || n === undefined) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}k`;
  return n.toLocaleString();
}

const rfRateText = computed(() => {
  if (!hasAfh.value || !lq.value) return '—';
  if (autoPoll.value) {
    const hz = props.store.state.receiverLqRateHz;
    return hz !== null && hz !== undefined ? `${hz.toLocaleString()} Hz` : '—';
  }
  return formatCompactCount(lq.value.rxOkCount);
});

function formatClock(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false});
}

const lastReadText = computed(() => {
  const ts = Math.max(props.store.state.receiverAfhAt || 0, props.store.state.receiverLqAt || 0);
  return formatClock(ts);
});
const rescanQualityTag = computed(() => {
  const q = props.store.state.receiverRescanQuality;
  if (q === 'confirmed') return 'QUIET OK';
  if (q === 'unconfirmed') return 'QUIET ?';
  if (q === 'forced') return 'FORCED';
  return '';
});

// SVG chart geometry: 38 channels across 2404..2478 MHz, Y-axis -100..-30 dBm
const VB_W = 860;
const VB_H = 336;
const PAD_L = 44;
const PAD_R = 14;
const PAD_T = 38;
const PAD_B = 34;
const PLOT_W = VB_W - PAD_L - PAD_R;
const PLOT_H = VB_H - PAD_T - PAD_B;
const DBM_MIN = -100;
const DBM_MAX = -30;

function yForDbm(dbm) {
  const clamped = Math.max(DBM_MIN, Math.min(DBM_MAX, dbm));
  const frac = (clamped - DBM_MIN) / (DBM_MAX - DBM_MIN);
  return PAD_T + PLOT_H * (1 - frac);
}

function xForMhz(mhz) {
  const frac = (mhz - 2403) / (2479 - 2403);
  return PAD_L + Math.max(0, Math.min(1, frac)) * PLOT_W;
}

const yTicks = [-90, -70, -50].map(dbm => ({dbm, y: yForDbm(dbm)}));
const xTicks = [2404, 2412, 2424, 2436, 2450, 2462, 2474, 2478].map(mhz => ({mhz, x: xForMhz(mhz)}));

const wifiBands = [
  {id: 'CH1', start: 2403, end: 2423, y: 14},
  {id: 'CH6', start: 2426, end: 2448, y: 14},
  {id: 'CH11', start: 2451, end: 2473, y: 14},
  {id: 'CH13', start: 2461, end: 2479, y: 26}
].map(b => ({
  ...b,
  x1: xForMhz(b.start),
  x2: xForMhz(b.end),
  mid: (xForMhz(b.start) + xForMhz(b.end)) / 2
}));

function wifiOverlapLabel(mhz) {
  const tags = [];
  if (mhz >= 2401 && mhz <= 2423) tags.push('Wi-Fi CH1');
  if (mhz >= 2426 && mhz <= 2448) tags.push('Wi-Fi CH6');
  if (mhz >= 2451 && mhz <= 2473) tags.push('Wi-Fi CH11');
  if (mhz >= 2461 && mhz <= 2483) tags.push('CH13');
  return tags.length ? tags.join(' / ') : props.store.t('Wi-Fi 保护频带');
}

const bars = computed(() => {
  const a = afh.value;
  if (!a?.spectrum?.length || !scanValid.value) return [];
  const slotOf = new Map();
  a.chTable.forEach((mhz, idx) => {
    if (!slotOf.has(mhz) || (isLinked.value && genAligned.value && idx === a.chIdx)) {
      slotOf.set(mhz, idx);
    }
  });
  const stepW = PLOT_W / a.spectrum.length;
  const barW = Math.max(7, stepW - 6);
  const slotDbm = genAligned.value ? (lq.value?.slotDbm || []) : [];
  return a.spectrum.map((row, i) => {
    const slot = slotOf.has(row.mhz) ? slotOf.get(row.mhz) : null;
    const isActive = Boolean(isLinked.value && genAligned.value && slot !== null && slot === a.chIdx && row.mhz === a.activeCh);
    const isLoud = row.dbm >= -70;
    const role = isActive ? 'active' : slot !== null ? 'pool' : isLoud ? 'loud' : 'bg';
    const y = yForDbm(row.dbm);
    const h = Math.max(3, PAD_T + PLOT_H - y);
    const cx = PAD_L + (i + 0.5) * stepW;
    let linkDbm = null;
    if (genAligned.value && slot !== null && slotDbm[slot] !== null && slotDbm[slot] !== undefined) {
      linkDbm = slotDbm[slot];
    }
    const linkY = linkDbm !== null ? yForDbm(linkDbm) : null;
    const snrDb = linkDbm !== null ? Math.round(linkDbm - row.dbm) : null;
    return {
      ...row,
      slot,
      isActive,
      role,
      x: cx - barW / 2,
      cx,
      y,
      w: barW,
      h,
      linkDbm,
      linkY,
      snrDb,
      wifi: wifiOverlapLabel(row.mhz)
    };
  });
});

const linkMarkers = computed(() => bars.value.filter(b => b.linkDbm !== null));

const selectedBar = computed(() => (
  selectedMhz.value !== null ? (bars.value.find(b => b.mhz === selectedMhz.value) || null) : null
));

const inspectedBar = computed(() => {
  if (!bars.value.length) return null;
  if (hoveredMhz.value !== null) {
    return bars.value.find(b => b.mhz === hoveredMhz.value) || null;
  }
  if (selectedBar.value) return selectedBar.value;
  return bars.value.find(b => b.isActive) || bars.value[0];
});

const searchMarkers = computed(() => {
  const list = afh.value?.searchCh || [];
  return list.map(mhz => ({mhz, x: xForMhz(mhz)}));
});

const anyBusy = computed(() => (
  props.store.state.busy || props.store.state.receiverAfhBusy || props.store.state.receiverRescanBusy
));

const selectedIsPrimary = computed(() => Boolean(
  selectedBar.value
  && afh.value?.chTable?.[0] === selectedBar.value.mhz
  && (!isLinked.value || activeSlotIdx.value === 0)
));

const canApplyPin = computed(() => {
  if (
    !manualSelectEnabled.value
    || !hasAfh.value
    || !scanValid.value
    || !selectedBar.value
    || anyBusy.value
    || props.store.state.receiverPinUnsupported
  ) {
    return false;
  }
  const mhz = selectedBar.value.mhz;
  const primaryMhz = afh.value?.chTable?.[0];
  if (lockSingleChannel.value) {
    return !(isSingleLocked.value && mhz === primaryMhz);
  }
  if (isSingleLocked.value && mhz === primaryMhz) return false;
  if (!isSingleLocked.value && mhz === primaryMhz && (!isLinked.value || activeSlotIdx.value === 0)) return false;
  return true;
});

async function applySelectedChannel() {
  if (!canApplyPin.value || !selectedBar.value) return;
  const ok = await props.store.pinReceiverChannel(selectedBar.value.mhz, {
    mode: lockSingleChannel.value ? 1 : 0
  });
  if (ok) clearSelection();
}

async function restoreAutoAfh() {
  clearSelection();
  await props.store.rescanReceiverAfh();
}
</script>

<template>
  <div class="swiss-rf">
    <!-- Left 348px Swiss Instrument Monograph Column -->
    <aside class="rf-mono">
      <div class="mono-top">
        <div class="mono-kicker tabular">
          <span>nRF52820 · 2.4G</span>
          <span v-if="!isWireless" class="status-tag muted">■ USB</span>
          <span v-else-if="hasAfh" :class="['status-tag', rfStatusClass]">
            ■ {{ rfModeTag }} · {{ isLinked ? 'LINK' : 'IDLE' }}
          </span>
          <span v-else class="status-tag muted">■ STOCK</span>
        </div>

        <div class="rf-figure tabular">
          <span class="rf-hero brand">{{ hasAfh ? afh.activeCh : '—' }}</span>
          <span class="rf-unit">MHz</span>
          <span v-if="hasAfh && !isLinked" class="rf-idle-tag">{{ store.t('搜索监听') }}</span>
        </div>
      </div>

      <div class="spec-table tabular">
        <div class="spec-item tip-left">
          <div class="spec-k">HOPS</div>
          <div class="spec-v">{{ hasAfh ? afh.hopCount : '—' }}</div>
          <span class="swiss-tip" role="tooltip">{{ store.t('跳频次数') }}</span>
        </div>
        <div class="spec-item tip-right">
          <div class="spec-k">SCANS</div>
          <div class="spec-v">{{ hasAfh ? afh.scanCount : '—' }}</div>
          <span class="swiss-tip" role="tooltip">
            {{ store.t('接收器上电以来的扫频计数') }}
          </span>
        </div>
        <div class="spec-item tip-left">
          <div class="spec-k">FLOOR</div>
          <div class="spec-v">{{ hasAfh && floorAndPeak.floor !== null ? `${floorAndPeak.floor} dBm` : '—' }}</div>
          <span class="swiss-tip" role="tooltip">{{ store.t('上次扫频的环境底噪强度，越低越好') }}</span>
        </div>
        <div class="spec-item tip-right">
          <div class="spec-k">PEAK</div>
          <div :class="['spec-v', {danger: hasAfh && floorAndPeak.peak >= -70}]">
            {{ hasAfh && floorAndPeak.peak !== null ? `${floorAndPeak.peak} dBm` : '—' }}
          </div>
          <span class="swiss-tip" role="tooltip">{{ store.t('上次扫频的干扰峰值强度（≥ -70 dBm 为强干扰）') }}</span>
        </div>
        <template v-if="hasAfh">
          <div class="spec-item tip-left">
            <div class="spec-k">LINK</div>
            <div :class="['spec-v', {cobalt: activeLinkDbm !== null && activeLinkDbm > -70, danger: activeLinkDbm !== null && activeLinkDbm <= -78}]">
              {{ formatDbm(activeLinkDbm) }}
            </div>
            <span class="swiss-tip" role="tooltip">{{ store.t('当前驻留槽位的鼠标接收信号强度') }}</span>
          </div>
          <div class="spec-item tip-right">
            <div class="spec-k">SNR</div>
            <div :class="['spec-v', {danger: activeSnrDb !== null && activeSnrDb < 15}]">
              {{ formatSignedDb(activeSnrDb) }}
            </div>
            <span class="swiss-tip" role="tooltip">{{ store.t('当前信道信噪比（鼠标信号减去环境底噪，越大越好）') }}</span>
          </div>
          <div class="spec-item tip-left">
            <div class="spec-k">CRC ERR</div>
            <div :class="['spec-v', {danger: crcSummary.warn}]">{{ crcSummary.text }}</div>
            <span class="swiss-tip" role="tooltip">
              {{ store.t(autoPoll
                ? '累计硬件 CRC-16 失败帧数与当前窗口误码率'
                : '累计硬件 CRC-16 失败帧数与累计误码率') }}
            </span>
          </div>
          <div class="spec-item tip-right">
            <div class="spec-k">{{ autoPoll ? 'RX RATE' : 'RX PKTS' }}</div>
            <div class="spec-v">{{ rfRateText }}</div>
            <span class="swiss-tip" role="tooltip">
              {{ store.t(autoPoll ? '当前有效无线收包速率' : '接收器上电以来的有效接收帧数') }}
            </span>
          </div>
        </template>
      </div>

      <!-- 5-Channel Co-Edged Hop Table -->
      <div class="ch-section">
        <div class="ch-head">
          <span class="idx-label"><em>01</em>{{ store.t('跳频表') }}</span>
          <span v-if="hasAfh" class="idx-label tabular">
            {{ afh.searchCh[0] }} / {{ afh.searchCh[1] }}
          </span>
        </div>

        <div v-if="hasAfh" class="ch-list tabular">
          <button
            v-for="(mhz, idx) in afh.chTable"
            :key="idx"
            type="button"
            :class="['ch-row', {interactive: manualSelectEnabled && !store.state.receiverPinUnsupported, active: isLinked && idx === afh.chIdx, selected: selectedMhz === mhz, hover: hoveredMhz === mhz}]"
            @mouseenter="hoveredMhz = mhz"
            @mouseleave="hoveredMhz = null"
            @click="selectMhz(mhz)"
          >
            <span class="ch-left">
              <span class="ch-idx">0{{ idx + 1 }}</span>
              <span class="ch-mhz">{{ mhz }} MHz</span>
            </span>
            <span class="ch-right">
              <span class="ch-dbm">{{ scoreByMhz.has(mhz) ? `${scoreByMhz.get(mhz)} dBm` : '—' }}</span>
              <span :class="['sq-mark', isLinked && genAligned && idx === afh.chIdx ? 'cobalt' : '']"></span>
            </span>
          </button>
        </div>
        <div v-else class="ch-empty">—</div>
      </div>

      <!-- Bottom Snapshot, Rescan & Reset Controls -->
      <div class="rf-footer">
        <div class="meta-line tabular">
          <span>{{ isStale ? 'CACHED' : hasAfh && autoPoll ? 'LQ LIVE' : 'SNAPSHOT' }}<template v-if="rescanQualityTag"> · {{ rescanQualityTag }}</template></span>
          <span>{{ hasAfh ? lastReadText : '—' }}</span>
        </div>
        <div class="rf-act-row">
          <button
            class="sbtn sbtn-cobalt sbtn-sm"
            type="button"
            :disabled="!isWireless || anyBusy"
            @click="store.readReceiverAfh()"
          >{{ store.t('读取快照') }}</button>
          <button
            :class="['sbtn', 'sbtn-sm', {'sbtn-inv': autoPoll}]"
            type="button"
            :disabled="!hasAfh || store.state.receiverRescanBusy"
            @click="toggleAuto"
          >{{ store.t(autoPoll ? '停止读取' : '自动读取') }}</button>
        </div>
        <div v-if="hasAfh" class="rf-act-row rf-act-sub">
          <button
            class="sbtn sbtn-sm"
            type="button"
            :disabled="anyBusy"
            @click="store.rescanReceiverAfh()"
          >{{ store.t(store.state.receiverRescanBusy ? '扫频中…' : '立即扫频') }}</button>
          <button
            class="sbtn sbtn-sm"
            type="button"
            :disabled="anyBusy"
            @click="store.resetReceiverCounters()"
          >{{ store.t('清零计数') }}</button>
        </div>
        <div v-if="hasAfh && store.state.receiverRescanNeedsForce" class="rf-force-row">
          <button
            class="sbtn sbtn-sm sbtn-danger-ghost"
            type="button"
            :disabled="anyBusy"
            @click="store.rescanReceiverAfh({force: true})"
          >{{ store.t('强制普通扫频（未静默）') }}</button>
        </div>
      </div>
    </aside>

    <!-- Right Open Swiss Spectrum Analyzer -->
    <section class="rf-stage">
      <div class="stage-head">
        <div class="stage-head-left">
          <span class="idx-label"><em>02</em>{{ store.t('频谱分析') }}</span>
          <h2 class="stage-title brand tabular">2404 — 2478 MHz</h2>
        </div>

        <div v-if="hasAfh && scanValid" class="head-pin-bar tabular">
          <template v-if="manualSelectEnabled && selectedBar">
            <span v-if="hoveredMhz !== null && hoveredMhz !== selectedBar.mhz" class="head-target-chip">
              {{ selectedBar.mhz }} MHz
            </span>
            <span v-else-if="isSingleLocked && selectedBar.mhz === afh.chTable[0]" class="head-status danger">
              {{ store.t('已锁定') }}
            </span>
            <span v-else-if="selectedIsPrimary && !isSingleLocked" class="head-status muted">
              {{ store.t('当前主频') }}
            </span>

            <div class="mode-seg" role="group" :aria-label="store.t('信道切换模式')">
              <button
                type="button"
                :class="['seg-btn', {active: !lockSingleChannel}]"
                :disabled="anyBusy || store.state.receiverPinUnsupported"
                @click="lockSingleChannel = false"
              >{{ store.t('允许跳频') }}</button>
              <button
                type="button"
                :class="['seg-btn', 'seg-danger', {active: lockSingleChannel}]"
                :disabled="anyBusy || store.state.receiverPinUnsupported"
                @click="lockSingleChannel = true"
              >{{ store.t('强制单频') }}</button>
            </div>

            <button
              :class="['sbtn', 'sbtn-xs', lockSingleChannel ? 'sbtn-danger' : 'sbtn-cobalt']"
              type="button"
              :disabled="!canApplyPin"
              @click="applySelectedChannel"
            >{{ store.t(lockSingleChannel ? '锁定单频' : '设为主频') }}</button>

            <button
              v-if="isManualPin"
              class="sbtn sbtn-xs"
              type="button"
              :disabled="anyBusy"
              @click="restoreAutoAfh"
            >{{ store.t('恢复自动') }}</button>

            <button
              class="sbtn sbtn-icon sbtn-xs-icon"
              type="button"
              :aria-label="store.t('取消选择')"
              @click="clearSelection"
            >×</button>

            <span class="head-div" aria-hidden="true"></span>
          </template>

          <template v-else-if="isManualPin">
            <span :class="['sq-mark', isSingleLocked ? 'danger' : 'warn']"></span>
            <span :class="['head-status', isSingleLocked ? 'danger' : 'warn']">
              {{ store.t(
                isSingleLocked
                  ? '单频锁定 · {mhz} MHz（已禁用跳频，仅建议测试使用）'
                  : '手动主频 · {mhz} MHz（保留跳频备份，断联后恢复自动）',
                {mhz: afh.chTable[0]}
              ) }}
            </span>
            <button
              class="sbtn sbtn-xs"
              type="button"
              :disabled="anyBusy"
              @click="restoreAutoAfh"
            >{{ store.t('恢复自动') }}</button>
            <span class="head-div" aria-hidden="true"></span>
          </template>

          <button
            type="button"
            role="switch"
            :aria-checked="manualSelectEnabled"
            :disabled="store.state.receiverPinUnsupported"
            :class="['manual-toggle', 'has-tip', {on: manualSelectEnabled}]"
            @click="toggleManualSelect"
          >
            <span class="mt-txt">{{ store.t('手动选频') }}</span>
            <span class="mt-state">{{ manualSelectEnabled ? 'ON' : 'OFF' }}</span>
            <span class="mt-sq"></span>
            <span class="swiss-tip tip-down" role="tooltip">
              {{ store.t(
                store.state.receiverPinUnsupported
                  ? '当前接收器固件不支持手动指定信道'
                  : '开启后可点击频谱柱手动指定主信道或单频锁定；正常情况下不需要启用。'
              ) }}
            </span>
          </button>
        </div>
      </div>

      <div v-if="!isWireless" class="stage-empty">
        <span class="sq-mark"></span>
        <span>{{ store.t('当前为有线 USB，请连接 2.4G 接收器。') }}</span>
      </div>

      <div v-else-if="!afh" class="stage-empty">
        <span class="sq-mark"></span>
        <span>{{ store.t('当前接收器未启用 2.4G 频谱遥测（请刷入 HyperLuna 接收器固件）。') }}</span>
      </div>

      <div v-else-if="!scanValid" class="stage-empty">
        <span class="sq-mark"></span>
        <span>{{ store.t('尚无有效频谱数据（上次硬件扫频超时，请点击「立即扫频」重试）。') }}</span>
      </div>

      <template v-else>
        <div v-if="inspectedBar" class="chart-bar">
          <div class="inspector-readout tabular">
            <span class="ins-mhz">{{ inspectedBar.mhz }} MHz</span>
            <span class="ins-sep">/</span>
            <span :class="['ins-dbm', {danger: inspectedBar.dbm >= -70}]">{{ inspectedBar.dbm }} dBm</span>
            <span class="ins-sep">/</span>
            <span class="ins-wifi">{{ inspectedBar.wifi }}</span>
            <template v-if="inspectedBar.slot !== null">
              <span class="ins-sep">/</span>
              <span :class="['ins-slot', {cobalt: inspectedBar.isActive}]">CH{{ inspectedBar.slot }}</span>
            </template>
            <template v-if="inspectedBar.linkDbm !== null">
              <span class="ins-sep">/</span>
              <span class="ins-slot cobalt">LINK {{ formatDbm(inspectedBar.linkDbm) }}</span>
              <span class="ins-sep">/</span>
              <span class="ins-wifi">SNR {{ formatSignedDb(inspectedBar.snrDb) }}</span>
            </template>
            <span
              v-if="selectedBar && selectedBar.mhz === inspectedBar.mhz && inspectedBar.dbm >= -70"
              class="ins-flag danger has-tip"
              tabindex="0"
            >
              {{ store.t('高噪') }}
              <span class="swiss-tip tip-down" role="tooltip">
                {{ store.t('上次扫频环境底噪 ≥ -70 dBm，存在较强外部射频干扰，切入该频点可能增加误码或触发跳频。') }}
              </span>
            </span>
            <span
              v-if="inspectedBar.mhz <= 2414"
              class="ins-flag warn has-tip"
              tabindex="0"
            >
              {{ store.t('低频 EMI') }}
              <span class="swiss-tip tip-down" role="tooltip">
                {{ store.t('2404–2414 MHz 易受 USB 高速底噪自干扰，自动跳频已默认降权避开；正常情况下不建议选用。') }}
              </span>
            </span>
          </div>
        </div>

        <div class="chart-wrap">
          <svg
            class="rf-svg"
            :viewBox="`0 0 ${VB_W} ${VB_H}`"
            role="img"
            :aria-label="store.t('2.4G 射频频谱')"
            @mouseleave="hoveredMhz = null"
          >
            <!-- Wi-Fi Band Technical Drafting Brackets -->
            <g class="wifi-brackets">
              <template v-for="band in wifiBands" :key="band.id">
                <path
                  :d="`M ${band.x1} ${band.y + 4} L ${band.x1} ${band.y} L ${band.x2} ${band.y} L ${band.x2} ${band.y + 4}`"
                  fill="none"
                  class="wifi-line"
                />
                <text :x="band.mid" :y="band.y - 3" text-anchor="middle" class="wifi-lbl">
                  {{ band.id }}
                </text>
              </template>
            </g>

            <!-- Horizontal dBm Hairline Grid -->
            <g class="grid-lines">
              <line
                :x1="PAD_L"
                :y1="PAD_T + PLOT_H"
                :x2="VB_W - PAD_R"
                :y2="PAD_T + PLOT_H"
                class="axis-line"
              />
              <template v-for="tick in yTicks" :key="tick.dbm">
                <line
                  :x1="PAD_L"
                  :y1="tick.y"
                  :x2="VB_W - PAD_R"
                  :y2="tick.y"
                  :class="['grid-line', {threshold: tick.dbm === -70}]"
                />
                <text :x="PAD_L - 8" :y="tick.y + 3.5" text-anchor="end" class="axis-txt">
                  {{ tick.dbm }}
                </text>
              </template>
            </g>

            <!-- Active Channel Vertical Hairline Guide -->
            <line
              v-if="inspectedBar"
              :x1="inspectedBar.cx"
              :y1="PAD_T"
              :x2="inspectedBar.cx"
              :y2="PAD_T + PLOT_H"
              class="inspect-guide"
            />
            <g v-if="selectedBar" pointer-events="none">
              <line
                :x1="selectedBar.cx"
                :y1="PAD_T"
                :x2="selectedBar.cx"
                :y2="PAD_T + PLOT_H"
                :class="['select-guide', {danger: lockSingleChannel}]"
              />
              <polygon
                :points="`${selectedBar.cx},${PAD_T + 5} ${selectedBar.cx - 4},${PAD_T - 1} ${selectedBar.cx + 4},${PAD_T - 1}`"
                :class="['select-caret', {danger: lockSingleChannel}]"
              />
            </g>

            <!-- 38 Channel Ambient Noise RSSI Bars -->
            <g class="bars">
              <g
                v-for="bar in bars"
                :key="bar.mhz"
                :class="['bar-hit', {interactive: manualSelectEnabled && !store.state.receiverPinUnsupported}]"
                :role="manualSelectEnabled ? 'button' : undefined"
                :tabindex="manualSelectEnabled ? 0 : undefined"
                :aria-label="`${bar.mhz} MHz ${bar.dbm} dBm`"
                :aria-pressed="manualSelectEnabled ? selectedMhz === bar.mhz : undefined"
                @mouseenter="hoveredMhz = bar.mhz"
                @click="selectMhz(bar.mhz)"
                @keydown.enter.prevent="selectMhz(bar.mhz)"
                @keydown.space.prevent="selectMhz(bar.mhz)"
              >
                <rect
                  :x="bar.x - 3"
                  :y="PAD_T"
                  :width="bar.w + 6"
                  :height="PLOT_H"
                  fill="transparent"
                />
                <rect
                  :x="bar.x"
                  :y="bar.y"
                  :width="bar.w"
                  :height="bar.h"
                  :class="['rf-bar', bar.role, {hover: hoveredMhz === bar.mhz, selected: selectedMhz === bar.mhz, lock: selectedMhz === bar.mhz && lockSingleChannel}]"
                />
                <text
                  v-if="bar.slot !== null && bar.linkDbm === null"
                  :x="bar.cx"
                  :y="Math.max(PAD_T + 9, bar.y - 6)"
                  text-anchor="middle"
                  :class="['slot-tag', bar.role]"
                >{{ bar.slot + 1 }}</text>
              </g>
            </g>

            <!-- Live Mouse Signal & SNR Headroom Overlay -->
            <g v-if="linkMarkers.length" class="link-markers" pointer-events="none">
              <template v-for="m in linkMarkers" :key="`lk-${m.mhz}`">
                <line
                  :x1="m.cx"
                  :y1="m.y"
                  :x2="m.cx"
                  :y2="m.linkY"
                  :class="['snr-stem', m.isActive ? 'active' : 'pool']"
                />
                <polygon
                  :points="`${m.cx},${m.linkY - 4.5} ${m.cx + 4.5},${m.linkY} ${m.cx},${m.linkY + 4.5} ${m.cx - 4.5},${m.linkY}`"
                  :class="['link-diamond', m.isActive ? 'active' : 'pool']"
                />
                <text
                  v-if="m.isActive"
                  :x="m.cx"
                  :y="Math.max(PAD_T + 10, m.linkY - 8)"
                  text-anchor="middle"
                  class="link-lbl"
                >{{ Math.round(m.linkDbm) }}</text>
              </template>
            </g>

            <!-- Search Channel Baseline Ticks -->
            <g class="search-ticks">
              <polygon
                v-for="sm in searchMarkers"
                :key="sm.mhz"
                :points="`${sm.x},${PAD_T + PLOT_H + 1} ${sm.x - 3.5},${PAD_T + PLOT_H + 7} ${sm.x + 3.5},${PAD_T + PLOT_H + 7}`"
                class="search-tri"
              />
            </g>

            <!-- X-Axis MHz Ticks -->
            <g class="x-ticks">
              <text
                v-for="tick in xTicks"
                :key="tick.mhz"
                :x="tick.x"
                :y="VB_H - 8"
                text-anchor="middle"
                class="axis-txt"
              >{{ tick.mhz }}</text>
            </g>
          </svg>
        </div>

        <div class="stage-foot">
          <div class="legend-row">
            <span class="leg-item"><i class="leg-sq active"></i>{{ store.t('当前驻留信道') }}</span>
            <span class="leg-item"><i class="leg-sq pool"></i>{{ store.t('跳频表') }}</span>
            <span class="leg-item"><i class="leg-sq loud"></i>≥ -70 dBm</span>
            <span class="leg-item"><i class="leg-diamond"></i>{{ store.t('鼠标信号强度') }}</span>
          </div>
          <span class="foot-note">
            {{ store.t('频谱在开机、断联空闲 3 秒后或手动扫频时更新') }}
          </span>
        </div>
      </template>
    </section>
  </div>
</template>

<style scoped>
.swiss-rf {
  flex: 1;
  display: grid;
  grid-template-columns: 348px minmax(0, 1fr);
  min-height: calc(100vh - 52px);
}

/* Left 348px Monograph Column (Exact Parity with PerformanceTab / ButtonsTab) */
.rf-mono {
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--rule);
  padding-bottom: 52px;
}

.mono-top {
  padding: 18px 28px 13px;
  border-bottom: 1px solid var(--rule);
}

.mono-kicker {
  display: flex;
  justify-content: space-between;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.1em;
  color: var(--ink-3);
  margin-bottom: 10px;
}

.status-tag.live { color: var(--cobalt); }
.status-tag.warn { color: var(--warn); }
.status-tag.danger { color: var(--danger); }
.status-tag.muted { color: var(--ink-3); }

.rf-figure {
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.rf-hero {
  font-size: 38px;
  line-height: 0.9;
  letter-spacing: 0.02em;
  color: var(--ink);
}

.rf-unit {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.08em;
  color: var(--ink-3);
}

.rf-idle-tag {
  margin-left: auto;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.06em;
  color: var(--ink-3);
}

.spec-table {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 9px 16px;
  padding: 12px 28px;
  border-bottom: 1px solid var(--rule);
}

.spec-item {
  position: relative;
  cursor: default;
}

.spec-k {
  font-size: 9.5px;
  font-weight: 600;
  letter-spacing: 0.1em;
  color: var(--ink-3);
}

.swiss-tip {
  position: absolute;
  bottom: calc(100% + 6px);
  z-index: 30;
  width: max-content;
  max-width: 220px;
  padding: 6px 9px;
  background: var(--inv-bg);
  color: var(--inv-ink);
  font-style: normal;
  font-size: 11px;
  font-weight: 500;
  line-height: 1.45;
  letter-spacing: 0;
  text-align: left;
  white-space: normal;
  pointer-events: none;
  opacity: 0;
  transform: translateY(3px);
  transition: opacity 0.12s ease, transform 0.12s ease;
}

.swiss-tip.tip-down {
  top: calc(100% + 7px);
  bottom: auto;
  right: 0;
  z-index: 40;
  max-width: 260px;
  transform: translateY(-3px);
}

.tip-left .swiss-tip { left: 0; }
.tip-right .swiss-tip { right: 0; }

.spec-item:hover .swiss-tip,
.has-tip:hover .swiss-tip,
.has-tip:focus-visible .swiss-tip {
  opacity: 1;
  transform: translateY(0);
}

.spec-v {
  margin-top: 2px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink);
}

.spec-v.cobalt { color: var(--cobalt); }
.spec-v.danger { color: var(--danger); }

.ch-section {
  display: flex;
  flex-direction: column;
}

.ch-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  padding: 11px 28px 8px;
  border-bottom: 1px solid var(--rule);
}

.ch-list {
  display: flex;
  flex-direction: column;
}

.ch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8.5px 28px;
  border: 0;
  border-bottom: 1px solid var(--rule);
  background: transparent;
  text-align: left;
  cursor: default;
  transition: background-color 0.1s ease;
}

.ch-row.interactive {
  cursor: pointer;
}

.ch-row:hover,
.ch-row.hover {
  background: var(--paper-tint);
}

.ch-row.active {
  background: var(--cobalt-soft);
  box-shadow: inset 3px 0 0 var(--cobalt);
}

.ch-row.selected:not(.active) {
  background: var(--paper-tint);
  box-shadow: inset 3px 0 0 var(--ink);
}

.ch-row.selected.active {
  box-shadow: inset 3px 0 0 var(--cobalt), inset -2px 0 0 var(--cobalt);
}

.ch-left {
  display: inline-flex;
  align-items: center;
  gap: 10px;
}

.ch-idx {
  font-size: 10px;
  font-weight: 700;
  color: var(--ink-4);
}

.ch-row.active .ch-idx { color: var(--cobalt); }

.ch-mhz {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink);
}

.ch-right {
  display: inline-flex;
  align-items: center;
  gap: 10px;
}

.ch-dbm {
  font-size: 11.5px;
  color: var(--ink-3);
}

.ch-empty {
  padding: 20px 28px;
  font-size: 12px;
  color: var(--ink-4);
}

.rf-footer {
  margin-top: auto;
  border-top: 1px solid var(--rule);
  padding: 12px 28px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.meta-line {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.06em;
  color: var(--ink-3);
}

.meta-line > span:nth-child(2) { color: var(--ink-2); }

.rf-act-row {
  margin-top: 4px;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.rf-act-sub {
  margin-top: 0;
}

.rf-force-row {
  display: grid;
  grid-template-columns: 1fr;
}

.sbtn-danger-ghost {
  border-color: var(--danger);
  color: var(--danger);
}

.sbtn-danger-ghost:hover:not(:disabled) {
  background: var(--danger);
  color: #ffffff;
}

/* Right Open Swiss Analyzer */
.rf-stage {
  display: flex;
  flex-direction: column;
  padding-bottom: 52px;
  min-width: 0;
}

.stage-head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px 20px;
  flex-wrap: wrap;
  padding: 20px 32px 16px;
  border-bottom: 1px solid var(--rule);
}

.stage-head-left {
  display: flex;
  flex-direction: column;
}

.chart-bar {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  padding: 16px 32px 0;
  min-height: 36px;
}

.stage-title {
  margin: 6px 0 0;
  font-size: 22px;
  line-height: 1.05;
  letter-spacing: 0.02em;
  color: var(--ink);
}

.inspector-readout {
  display: inline-flex;
  align-items: baseline;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--ink-2);
}

.ins-flag {
  position: relative;
  display: inline-flex;
  align-items: center;
  padding: 0 5px;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.04em;
  border: 1px solid currentColor;
  cursor: help;
}
.ins-flag.warn { color: var(--warn); background: var(--warn-soft); }
.ins-flag.danger { color: var(--danger); background: var(--danger-soft); }

.head-pin-bar {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
  margin-left: auto;
}

.head-target-chip {
  font-size: 11px;
  font-weight: 700;
  color: var(--cobalt);
  padding: 0 6px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  background: var(--cobalt-soft);
}

.head-status {
  font-size: 11px;
  font-weight: 600;
}
.head-status.muted { color: var(--ink-3); }
.head-status.warn { color: var(--warn); }
.head-status.danger { color: var(--danger); }

.mode-seg {
  display: inline-flex;
  border: 1px solid var(--rule-strong);
  height: 28px;
}

.seg-btn {
  position: relative;
  padding: 0 10px;
  border: 0;
  background: transparent;
  color: var(--ink-2);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
  transition: background-color 0.1s ease, color 0.1s ease;
}

.seg-btn + .seg-btn {
  border-left: 1px solid var(--rule-strong);
}

.seg-btn:hover:not(:disabled):not(.active) {
  background: var(--paper-tint);
  color: var(--ink);
}

.seg-btn.active {
  background: var(--inv-bg);
  color: var(--inv-ink);
}

.seg-btn.seg-danger.active {
  background: var(--danger);
  color: #ffffff;
}

.sbtn-xs {
  height: 28px;
  padding: 0 10px;
  font-size: 11px;
}

.sbtn-xs-icon {
  width: 26px;
  height: 28px;
  font-size: 14px;
}

.head-pin-bar .sbtn-danger:hover:not(:disabled) {
  background: var(--danger);
  border-color: var(--danger);
  color: #ffffff;
}

.head-div {
  width: 1px;
  height: 14px;
  background: var(--rule-strong);
  margin: 0 2px;
}

.manual-toggle {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border: 0;
  border-top: 2px solid var(--rule-strong);
  background: transparent;
  white-space: nowrap;
  transition: background-color 0.12s ease, border-color 0.12s ease;
}

.manual-toggle:hover:not(:disabled) {
  background: var(--paper-tint);
}

.manual-toggle.on {
  border-top: 3px solid var(--cobalt);
  background: var(--cobalt-soft);
}

.mt-txt {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-2);
}

.manual-toggle.on .mt-txt {
  color: var(--ink);
}

.mt-state {
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: var(--ink-3);
}

.manual-toggle.on .mt-state {
  color: var(--cobalt);
}

.mt-sq {
  width: 9px;
  height: 9px;
  border: 1.5px solid var(--ink-3);
  display: inline-block;
}

.manual-toggle.on .mt-sq {
  border-color: var(--cobalt);
  background: var(--cobalt);
}

.ins-mhz {
  font-weight: 700;
  color: var(--ink);
}

.ins-dbm.danger { color: var(--danger); font-weight: 700; }
.ins-sep { color: var(--ink-4); }
.ins-slot { font-weight: 700; color: var(--ink); }
.ins-slot.cobalt { color: var(--cobalt); }

.stage-empty {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 32px;
  font-size: 13px;
  color: var(--ink-2);
}

.chart-wrap {
  flex: 1;
  display: flex;
  align-items: center;
  padding: 10px 32px 12px;
  min-height: 300px;
}

.rf-svg {
  width: 100%;
  height: auto;
  display: block;
}

.wifi-line {
  stroke: var(--rule-strong);
  stroke-width: 1;
}

.wifi-lbl {
  font-size: 9px;
  font-weight: 600;
  letter-spacing: 0.08em;
  fill: var(--ink-3);
}

.axis-line {
  stroke: var(--rule-strong);
  stroke-width: 1;
}

.grid-line {
  stroke: var(--rule);
  stroke-width: 1;
  stroke-dasharray: 2 3;
}

.grid-line.threshold {
  stroke: var(--rule-strong);
}

.inspect-guide {
  stroke: var(--rule-strong);
  stroke-width: 1;
  stroke-dasharray: 2 2;
}

.select-guide {
  stroke: var(--cobalt);
  stroke-width: 1.2;
  opacity: 0.8;
}

.select-guide.danger {
  stroke: var(--danger);
}

.select-caret {
  fill: var(--cobalt);
}

.select-caret.danger {
  fill: var(--danger);
}

.bar-hit {
  cursor: default;
}

.bar-hit.interactive {
  cursor: pointer;
}

.bar-hit:focus {
  outline: none;
}

.bar-hit:focus-visible .rf-bar {
  stroke: var(--cobalt);
  stroke-width: 1.5;
}

.axis-txt {
  font-size: 10px;
  fill: var(--ink-3);
}

.rf-bar { transition: opacity 0.1s ease; }
.rf-bar.bg { fill: var(--ink-4); opacity: 0.55; }
.rf-bar.loud { fill: var(--danger); opacity: 0.78; }
.rf-bar.pool { fill: var(--ink); opacity: 0.8; }
.rf-bar.active { fill: var(--cobalt); opacity: 1; }
.rf-bar.hover { opacity: 1; }
.rf-bar.selected {
  opacity: 1;
  stroke: var(--cobalt);
  stroke-width: 1.5;
}
.rf-bar.selected.lock {
  stroke: var(--danger);
}

.slot-tag {
  font-size: 9px;
  font-weight: 700;
}
.slot-tag.active { fill: var(--cobalt); }
.slot-tag.pool { fill: var(--ink-2); }

.snr-stem {
  stroke-width: 1.2;
  stroke-dasharray: 2 2;
}
.snr-stem.active { stroke: var(--cobalt); opacity: 0.75; }
.snr-stem.pool { stroke: var(--ink-3); opacity: 0.55; }

.link-diamond {
  stroke: var(--paper);
  stroke-width: 1.25;
}
.link-diamond.active { fill: var(--cobalt); }
.link-diamond.pool { fill: var(--ink); }

.link-lbl {
  font-size: 9.5px;
  font-weight: 700;
  fill: var(--cobalt);
}

.search-tri {
  fill: var(--ink-3);
}

.stage-foot {
  border-top: 1px solid var(--rule);
  padding: 12px 32px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.legend-row {
  display: flex;
  align-items: center;
  gap: 16px;
  flex-wrap: wrap;
  font-size: 11px;
  color: var(--ink-2);
}

.leg-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.leg-sq {
  width: 7px;
  height: 7px;
  display: inline-block;
}
.leg-sq.active { background: var(--cobalt); }
.leg-sq.pool { background: var(--ink); opacity: 0.8; }
.leg-sq.loud { background: var(--danger); opacity: 0.78; }

.leg-diamond {
  width: 7px;
  height: 7px;
  display: inline-block;
  background: var(--cobalt);
  transform: rotate(45deg);
}

.foot-note {
  font-size: 11px;
  color: var(--ink-3);
}

@media (max-width: 1100px) {
  .swiss-rf { grid-template-columns: 1fr; }
  .rf-mono {
    border-right: 0;
    border-bottom: 1px solid var(--rule);
    padding-bottom: 0;
  }
}
</style>
