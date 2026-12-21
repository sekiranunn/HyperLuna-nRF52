# HyperLuna

[English](README.md) | 简体中文

网页驱动：[sekiranunn.github.io/HyperLuna-nRF52](https://sekiranunn.github.io/HyperLuna-nRF52/)

本项目依托 [hyperdrako](https://gitlab.jaceee.dev/open/hyperdrako) 与 [SuperLamzu](https://github.com/Nuitfanee/SuperLamzu) 的研究与架构，为 LUNAFURY LUNA33 移植并开发第三方固件、Windows 刷写程序及 WebHID 网页驱动。仅供学习与研究。

## 支持设备

| 设备 | 芯片 | 原厂基底与范围 |
| --- | --- | --- |
| LUNA33 鼠标 | `nRF52840` + `PAW3950` | 原厂 `0.0.26.0`（支持从更低官方版本升级，Bootloader `B0.02.xx`） |
| LUNA33 2.4G 接收器 | `AT32F405` + `nRF52820` | 原厂 `0.0.24.0` / `0.0.25.0` / `0.0.26.0`；v2.0.0 刷写 `nRF52820` 与 `AT32F405`，v1.0.0 仅修改 `nRF52820` |

只适用于 Nordic nRF52840 主控版本的 LUNA33，不支持采用 nRF54H20 的 EVO 或其他型号，鼠标与接收器固件不能互刷。

## 安装与恢复原厂

下载仓库 [flasher/](flasher/) 中的 Windows x64 刷写程序：

- [HyperLuna-LUNA33-v2.0.0-windows-x64.exe](flasher/HyperLuna-LUNA33-v2.0.0-windows-x64.exe)

程序已内置 HyperLuna v2.0.0、v1.0.0 和原厂 `0.0.26.0` 固件，无需 Python 或额外 `.bin` 文件，运行需要 Windows 10/11 x64 和 Microsoft Edge WebView2 Runtime。

刷写前请退出官方驱动并关闭正在连接鼠标的网页，插入接收器、用 USB 数据线直连鼠标，选择版本后按界面提示点击「安装 HyperLuna」或「恢复原厂」即可，过程中不要拔线或休眠。正常模式下程序会在擦写鼠标和接收器 `nRF52820` 前自动把原机固件和鼠标配置（网页驱动可读 JSON）备份到同目录的 `hyperluna_backups/`，写入校验失败时自动回滚；接收器 `AT32F405` 不支持擦除前备份，校验失败时自动回滚原厂固件。若设备已停留在 DFU 模式，重新打开程序可直接恢复。需要刷回旧备份时，也可以在界面中选择本地 `.bin` 刷入。

## 当前功能

- USB 相位锁、光学帧同步、原厂时序、34 个扩展 FPS 预设、落地平滑减弱、精细 LOD。
- 配套接收器 ABS-Stream 无线链路、2.4 GHz 频谱扫描、自适应跳频 AFH、手动选频 / 单频锁定与实时链路质量遥测。
- 5 键独立消抖、可自定义抬起与落地防误触、修复原厂微动轮询率异常。
- WebHID 网页驱动、表面光学、回报率与微动回弹等诊断工具、配置 JSON 导入导出。

## 更新日志

### v2.0.0

- 新增 USB 相位锁
- 新增光学帧同步
- 新增 2.4G 手动选频与单频锁定
- 网页驱动新增玻璃表面状态显示，优化回报率测试的采样窗口与峰值统计

## 本地运行网页驱动

需要 Node.js 22+：

```powershell
npm ci
npm run build:pages
npm test
npm run dev
```

## 风险与声明

刷写第三方固件可能导致设备无法启动、连接或输入异常、数据丢失，并可能影响原厂保修。即使程序带有擦写前备份与校验回滚，断电、拔线或硬件异常仍可能导致无法通过 USB 恢复。调整传感器时序、帧同步、消抖和无线跳频参数也会影响手感、续航与稳定性，请确认能自行承担风险后再操作。

本项目为独立研究项目，并非 LUNAFURY 官方产品，与 LUNAFURY 不存在开发、授权、认证或担保关系。使用者自行评估并承担操作风险；法律规定不能排除的责任不受本声明影响。

驱动与工具源码采用 [MIT 协议](LICENSE)。原厂固件、上游参考项目及相关商标归各权利人所有；内置字体采用 SIL OFL 1.1（[Librestile](src/assets/fonts/OFL-Librestile.txt)、[Saira](src/assets/fonts/OFL-Saira.txt)），刷写工具第三方许可见 [THIRD_PARTY_LICENSES.txt](flasher/THIRD_PARTY_LICENSES.txt)。
