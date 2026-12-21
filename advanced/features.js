// HyperLuna Rev 54+ ships a single unified LUNA33_HYPERLUNA mouse firmware (id=2, mask=41,
// 5-key independent 0.1 ms debounce schema=2, 34 FPS presets, runtime save status, quiet window,
// customizable non-latching Lift & Landing Guard, and per-slot reduced landing smoothing).
export const MIN_REVISION = 54;
export const PUBLIC_VERSION = 'v2.0.0';
export const PUBLIC_VERSION_V1 = 'v1.0.0';
export const REVISION_LABELS = Object.freeze({54: PUBLIC_VERSION_V1, 61: PUBLIC_VERSION});
export const HYPERLUNA_VARIANT = Object.freeze({
  id: 2,
  name: 'LUNA33_HYPERLUNA',
  mask: 41,
  buttonCount: 5
});
export const DEFAULT_FEATURES = Object.freeze({
  ...HYPERLUNA_VARIANT,
  implementationRevision: MIN_REVISION
});

export function formatFirmwareVersion(revision) {
  if (!revision) return '';
  return REVISION_LABELS[revision] || `R${revision}`;
}

export function decodeFeatures(reply) {
  if (
    reply.length !== 23 ||
    reply[17] !== HYPERLUNA_VARIANT.id ||
    reply[18] !== HYPERLUNA_VARIANT.mask ||
    reply[19] !== 2 ||
    reply[20] !== HYPERLUNA_VARIANT.buttonCount ||
    reply[22] !== 7
  ) {
    throw Error('未识别的 LF33 固件功能版本');
  }
  if (reply[21] < MIN_REVISION) {
    throw Error('当前固件版本过旧，请升级至 HyperLuna v1.0.0 及以上');
  }
  return {...HYPERLUNA_VARIANT, implementationRevision: reply[21]};
}
