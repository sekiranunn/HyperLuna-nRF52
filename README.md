# HyperLuna

English | [简体中文](README.zh-CN.md)

WebHID Driver / 网页驱动: [sekiranunn.github.io/HyperLuna-nRF52](https://sekiranunn.github.io/HyperLuna-nRF52/)

Built on the research and architecture of [hyperdrako](https://gitlab.jaceee.dev/open/hyperdrako) and [SuperLamzu](https://github.com/Nuitfanee/SuperLamzu), this project ports and extends custom firmware for the LUNAFURY LUNA33 alongside a Windows flasher and WebHID driver. For learning and research only.

## Supported Devices

| Device | Chips | Stock Baseline & Scope |
| --- | --- | --- |
| LUNA33 Mouse | `nRF52840` + `PAW3950` | Stock `0.0.26.0` (upgrades from lower stock versions supported; bootloader `B0.02.xx`) |
| LUNA33 2.4G Receiver | `AT32F405` + `nRF52820` | Stock `0.0.24.0` / `0.0.25.0` / `0.0.26.0`; v2.0.0 updates `nRF52820` and `AT32F405`, v1.0.0 modifies `nRF52820` only |

Only for the Nordic nRF52840 version of the LUNA33. Not compatible with the nRF54H20 EVO or other models, and mouse and receiver firmware are not interchangeable.

## Install or Restore Stock

Download the Windows x64 flasher from [flasher/](flasher/):

- [HyperLuna-LUNA33-v2.0.0-windows-x64.exe](flasher/HyperLuna-LUNA33-v2.0.0-windows-x64.exe)

It bundles HyperLuna v2.0.0, v1.0.0, and stock `0.0.26.0` images for both mouse and receiver, with no Python or separate `.bin` files needed. Windows 10/11 x64 and the Microsoft Edge WebView2 Runtime are required.

Before flashing, close the official driver and any browser tab connected to the mouse. Plug in the receiver, connect the mouse over USB, choose the target version, and click Install HyperLuna or Restore Stock. Do not unplug or let the PC sleep during flashing. In normal mode, the tool saves a full flash backup and a WebHID-readable JSON config backup to `hyperluna_backups/` next to the executable before erasing the mouse or receiver `nRF52820`, and rolls back automatically if verification fails; the receiver `AT32F405` cannot be pre-read before erasing and rolls back to bundled stock firmware if verification fails. If a device is already in DFU mode, relaunch the tool to recover directly. You can also load a saved `.bin` via the local image option.

## Features

- USB Phase Lock, Optical Frame Sync, stock timing, 34 extended FPS presets, reduced landing smoothing, and fine LOD.
- ABS-Stream wireless link with the paired receiver, 2.4 GHz spectrum scanning, Adaptive Frequency Hopping (AFH), manual channel selection / single-channel lock, and live link-quality telemetry.
- Independent 5-button debounce, customizable lift/landing click guard, and fixed stock optical switch scan-rate bug.
- WebHID driver for wired/wireless configuration, optical surface, polling rate, and switch-bounce diagnostics, and JSON config import/export.

## Changelog

### v2.0.0

- Added USB Phase Lock
- Added Optical Frame Sync
- Added 2.4G manual channel selection and single-channel lock
- Added glass-surface status to the web driver and improved polling rate test sampling window and peak calculation

## Run WebHID Driver Locally

Requires Node.js 22+:

```powershell
npm ci
npm run build:pages
npm test
npm run dev
```

## Risks and Disclaimer

Flashing third-party firmware can render a device unbootable, cause connection or input problems, result in data loss, or affect warranty. Even with pre-erase backups and automatic rollback on verify failure, power loss, cable disconnection, or hardware faults can still make USB recovery impossible. Changing sensor timing, frame sync, debounce, and wireless hopping parameters can also affect tracking feel, battery life, and stability. Proceed only if you accept these risks.

This is an independent research project, not an official LUNAFURY product, and is not developed, authorized, certified, or warranted by LUNAFURY. Users assume the risk of operating it; nothing here excludes liability that cannot legally be excluded.

Driver and tooling source code is licensed under [MIT](LICENSE). Stock firmware, upstream reference projects, and trademarks belong to their respective owners; bundled fonts use SIL OFL 1.1 ([Librestile](src/assets/fonts/OFL-Librestile.txt), [Saira](src/assets/fonts/OFL-Saira.txt)), and flasher third-party licenses are in [THIRD_PARTY_LICENSES.txt](flasher/THIRD_PARTY_LICENSES.txt).
