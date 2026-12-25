export const frontendFiles = ['advanced/index.html'];
export const spaOfficialAssets = [
  'favicon.ico',
  'css/fonts_hyperos_misans.css',
  'img/mouseLine.ff2c2f85.png',
  'img/mouseLine_night.9b84629d.png'
];
export const sourceFiles = [
  ...frontendFiles, 'index.html', 'vite.config.js',
  'device-lock.js', 'device-access.js', 'i18n.js',
  'build-pages.mjs', 'publication-manifest.mjs',
  'package.json', 'package-lock.json', 'official-manifest.json', 'variants/targets.json',
  'advanced/protocol.js', 'advanced/protocol-definitions.json', 'advanced/features.js', 'advanced/demo.js', 'advanced/lod.js',
  'src/main.js', 'src/App.vue', 'src/store/driver.js', 'src/lib/calibration.js',
  'src/styles/tokens.css', 'src/styles/base.css',
  'src/components/TopBar.vue', 'src/components/ConnectView.vue',
  'src/components/PerformanceTab.vue', 'src/components/AngleDial.vue', 'src/components/ButtonsTab.vue',
  'src/components/RegistersTab.vue', 'src/components/SpectrumTab.vue', 'src/components/CalibrateTab.vue',
  'src/components/PendingBar.vue', 'src/components/RegisterConfirmModal.vue',
  'tests/protocol.test.js', 'tests/button-debounce.test.js', 'tests/debounce-reactivity.test.js',
  'tests/runtime-status.test.js', 'tests/access-pages.test.js', 'tests/calibration.test.js',
  'tests/lod.test.js', 'tests/i18n.test.js', 'tests/no-phase.test.js',
  '.github/workflows/pages.yml', '.gitattributes'
];
export const stockImage = {
  id: 'stock', name: '官方固件 0.26', file: 'stock.bin', bytes: 99008,
  sha256: '416f47366144d1773f37cc6b993f8f43332dba2746bc9cce13e732c038b93057'
};
export const receiverStockImage = {
  id: 'LUNA33_820_STOCK',
  name: '官方 820 固件 0.26',
  file: 'LUNA33_820_STOCK.bin',
  target: 'nRF52820',
  dfu_target: 1,
  base: '0x7000',
  bytes: 28672,
  sha256: '18e2c1046591574eb5ea9e2428d00ffe33b374cc219623ef9d99b37e3f2b4c14',
  hardware_tested: true,
  at405_modified: false,
  protocol: 'STOCK_820_026'
};
export const at405StockImage = {
  id: 'LUNA33_AT405_STOCK',
  name: '官方 AT405 固件 0.26',
  file: 'LUNA33_AT405_STOCK.bin',
  target: 'AT32F405',
  dfu_target: 0,
  base: '0x08006000',
  bytes: 30124,
  sha256: '1707688549aab4a78f5efa52ae16c302bbe5f7ee551c7bc2092072eac922daaf',
  hardware_tested: true,
  at405_modified: false,
  protocol: 'STOCK_AT405_026'
};
export function publicCatalogue(catalogue) {
  const keys = ['id', 'name', 'file', 'sha256', 'bytes', 'recommended', 'features', 'variant_id', 'capabilities', 'hardware_tested', 'debounce_schema', 'button_count', 'implementation_revision', 'config_storage_version', 'paired_receiver', 'paired_at405'];
  const rxKeys = ['id', 'name', 'file', 'target', 'dfu_target', 'base', 'bytes', 'sha256', 'hardware_tested', 'at405_modified', 'protocol'];
  const result = {
    application: 'Luna33', base: '0x6000', bytes: 99008,
    images: catalogue.images.map(image => Object.fromEntries(keys.filter(key => key in image).map(key => [key, image[key]])))
  };
  if (Array.isArray(catalogue.receiver_images) && catalogue.receiver_images.length) {
    result.receiver_images = catalogue.receiver_images.map(image => Object.fromEntries(rxKeys.filter(key => key in image).map(key => [key, image[key]])));
  }
  return result;
}
