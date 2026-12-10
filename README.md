# TOYIN PANEL INSTALLER BOT

Independent Telegram bot project. Node.js 20+, no native SQLite modules.

## Setup
1. Install Node.js 20 or newer.
2. Copy `.env` and replace `BOT_TOKEN` with a newly generated token from @BotFather. If a previous token was shared in chat, revoke it first.
3. `npm install`
4. `npm start`

## Current provisioning boundary — READ BEFORE USE
The bot now edits one Telegram status message while installation runs, instead of sending a new Telegram message for every log line. Log lines are timestamped in West Africa Time (WAT), and the display keeps a rolling tail of recent output. API tokens and the generated Wings configuration are deliberately excluded from the visible log. The installer also detects Fly.io/container environments without systemd and stops with a clear explanation.

This package includes a Pterodactyl path and a Pelican path. The Pelican path invokes the official Pelican installer in production profile and verifies the Docker stack and HTTPS endpoint. It intentionally does not claim Wings/node readiness: the admin must finish the Panel web installer and apply a node configuration. The Pterodactyl path provisions a Panel, location, node, allocations and Wings service, but it still needs a disposable VPS end-to-end acceptance test. Automatic full-catalog Egg synchronization and Wings heartbeat validation are not included yet. Do not use on production until tested on a disposable VPS.

Supported OS target for Pterodactyl: Ubuntu 22.04/24.04/26.04 and Debian 12/13. Pelican uses its own official installer preflight. Wings requires Docker-capable virtualization; OpenVZ/LXC environments may not support it. Public A records for panel and node domains must exist before certificate issuance. Required inbound ports typically include 80, 443, 8080, 2022 and the game allocations range.

One VPS is intended to host both Panel and Wings. This software makes no claim that an installation is complete until end-to-end checks are added and passed.


### API-token workflow clarification
Users should never be asked to provide an existing Panel or API token. However, do not assume the current internal Sanctum token is an Application API credential: the API-key generation/authentication path still requires correction and validation against the installed Panel release before the Application API stage can be considered complete.


### Resource checks

The installer no longer enforces a minimum RAM or free-disk threshold. It logs warnings and attempts the installation on any supported OS/architecture. Very small filesystems or low-memory VPSs can still fail naturally during package installation or service startup; disabling the preflight gate cannot create additional resources. Node capacity is based on detected resources rather than advertising a fixed minimum.


## Toyin Cloud Fly Machine support

The installer recognizes the current Toyin Cloud Ubuntu 24.04 image (Supervisor, PHP 8.3, Composer, MariaDB, Redis, PHP-FPM and Nginx). On that image it installs the Panel into `/data/pterodactyl`, keeps the Panel database in the preconfigured persistent MariaDB data directory, configures Nginx for Fly edge TLS termination, and manages the queue worker with Supervisor rather than systemd.

**Important limitation:** Fly Machines are container-based. This path installs and verifies the Panel runtime only. It does not install or claim a working Wings node, Docker daemon, allocations, or eggs. Fly Machines do not expose the host Docker daemon/kernel capabilities required for a normal Wings deployment. The bot reports this as a Panel-only installation, never as full Panel + Wings success. Use a conventional Ubuntu/Debian VPS with systemd and Docker daemon access for Wings.


## Panel selection
Use `/authorize` first to enter the VPS public host, SSH username, SSH port and password. The bot verifies SSH access for up to 60 seconds and saves the credentials encrypted for that Telegram user. Then use `/install` and choose Pterodactyl or Pelican; the saved VPS is used automatically. Use `/vps` to view the saved host and `/revokevps` to delete the authorization. Set a stable, long random `CREDENTIALS_SECRET` in `.env` so saved passwords remain decryptable across redeployments. The live status edits one Telegram message and displays only the latest three timestamped lines. Pelican deployment uses the official `https://pelican.dev/install.sh` installer with the production profile (Traefik, Panel, MariaDB and Redis). The bot does not ask for an administrator password in this path; complete the account creation page shown by Pelican after installation.

## Remaining acceptance items
- Import/synchronize the complete official Egg catalog (not implemented).
- Verify Wings heartbeat and a real test container (not yet tested end-to-end).
- Verify the Pterodactyl 2.0 API key, node and allocations on a disposable VPS.
- Configure Pelican Wings after completing the web installer and creating a node (not automated in this release).

## SSH connection diagnostics (updated build)
The installer now performs a TCP reachability check before starting SSH. If TCP fails, the status tells you whether the host/port is unreachable. If TCP succeeds but the SSH handshake times out, the port is reachable but is not completing an SSH greeting; verify that the entered port is the VPS `sshd` port (normally 22), that the provider firewall permits inbound SSH from the bot host's outbound IP, and that the SSH daemon is running. Do not enter a panel URL, HTTP port 80/443, or a Fly private address that is not routable from the bot host. SSH authorization retries TCP and SSH handshakes within a 60-second overall deadline, using short per-attempt timeouts and keepalives; authentication rejection is reported immediately. Passwords are not written to logs.


## M•Toyin Cloud machine defaults

For M•Toyin Cloud machines, enter the actual SSH username and public SSH port shown by the machine setup (commonly `root` and `22`). The machine image may listen on guest port `2222` while the provider maps public TCP port `22` to it; use the public port from the machine details.

### One-time VPS authorization fields
`/authorize` now collects these four fields in order: public HOST IPv4, SSH PORT (enter `22`), SSH USERNAME (enter `root`), and SSH PASSWORD. The bot tests the SSH connection for up to 60 seconds and only saves the credentials after SSH authentication succeeds. If the error is `TCP connect timed out`, the bot cannot reach `HOST_IP:22` at the network level; check the VPS public IP, inbound firewall/security-group rule for TCP 22, and that sshd is listening on port 22. A password or username change cannot fix a TCP timeout.
