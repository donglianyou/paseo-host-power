# Host Power Control

Manage sleep, reboot, shutdown, and Wake-on-LAN for paired Paseo hosts from one controller host. Open **Host Power Control** from the sidebar or Command Center to view connected hosts, trigger confirmed power actions, probe LAN reachability, and wake LAN computers.

## How it works

Install the plugin on your always-on controller computer using the **This host only** scope. The controller host sends local power commands on itself, broadcasts Wake-on-LAN magic packets over UDP to registered LAN devices, checks LAN Paseo health over TCP and HTTP `/api/health`, and submits power commands to other online Paseo hosts through a temporary terminal in an active workspace on the destination host.

The interface follows Paseo's language setting across all nine supported app languages: English, Simplified Chinese, Japanese, Korean, Spanish, French, Brazilian Portuguese, Russian, and Arabic.

## Setup and requirements

- Requires Paseo `>=0.15.0` on macOS, Windows, or Linux.
- The controller host must be online. Remote actions require the Paseo client to be connected to the target host and the target host to have at least one active Paseo workspace.
- The system account running the Paseo daemon needs OS permission to execute sleep, reboot, or shutdown commands (such as passwordless `sudo` or `systemd` permissions on Linux, or System Events automation / passwordless `sudo` on macOS).
- For Wake-on-LAN, register each LAN device's MAC address, IPv4 address, and subnet broadcast address. The target NIC and firmware must have Wake-on-LAN enabled. On macOS, enable network wake with `sudo pmset -a womp 1`.

## Capabilities, data access, and limitations

- **Cloud and container safety**: Detected cloud hosts and unregistered remote hosts only expose **Reboot**. Hosts running inside containers (such as Docker or Kubernetes) block direct host power control.
- **Confirmation and safeguards**: Every power action requires explicit confirmation showing the target host name, uses a configurable delay (1 to 30 seconds), deduplicates repeated requests, and enforces a short cooldown. An optional setting locks the **Shutdown** button on macOS hosts.
- **Data access**: Reads local network interface metadata, macOS `pmset -g` output, optional `~/.ssh/config` aliases, and optional saved SSH host aliases from Provider Accounts' `codex-source-routes.json`. Device lists and preferences are stored in host-scoped Paseo plugin settings. Optional SSH and Alibaba Cloud ECS reboot RPCs are included on the daemon side. SSH reboot trusts a new host's SSH key on first use (`StrictHostKeyChecking=accept-new`). If ECS is configured, credentials are stored locally with `0600` file permissions under `$PASEO_HOME/plugin-data/host-power/aliyun-routes.json` and sent only to Alibaba Cloud ECS HTTPS endpoints.
- **Limitations**: Rebooting or shutting down interrupts active agents and connections on the target host. Macs can wake from sleep over the network, but cannot be powered on via Wake-on-LAN after a full shutdown.
