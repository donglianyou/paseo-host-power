# Host Power Control

A Paseo plugin for sleeping, rebooting, and shutting down paired hosts from one controller. It can also check LAN reachability and wake registered devices with Wake-on-LAN. Detected cloud hosts only support reboot.

The UI follows Paseo's app language across all 9 supported languages (`en`, `zh-CN`, `ja`, `ko`, `es`, `fr`, `pt-BR`, `ru`, `ar`).

![Host Power Control](assets/screenshot.png)

## Installation

Requires Paseo 0.15.0 or later on macOS, Windows, or Linux. Install on your always-on controller host:

```sh
paseo plugin add github:donglianyou/paseo-host-power
```

Open **Host Power Control** from the sidebar or Command Center. Remote power actions require an active Paseo workspace on the target host. For Wake-on-LAN, enable it on the target and register its network details in the plugin.

See the [English overview](OVERVIEW.md) or [简体中文说明](OVERVIEW.zh-CN.md) for permissions, settings, and limitations.

## Development

```sh
npm install
npm run typecheck
npm test
```

[MIT license](LICENSE)
