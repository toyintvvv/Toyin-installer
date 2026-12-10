# TOYIN VPS PTERO INSTALL BOT

Independent Telegram bot project. Node.js 20+, no native SQLite modules.

## Setup
1. Install Node.js 20 or newer.
2. Copy `.env` and replace `BOT_TOKEN` with a newly generated token from @BotFather. If a previous token was shared in chat, revoke it first.
3. `npm install`
4. `npm start`

## Current provisioning boundary — READ BEFORE USE
The bot now edits one Telegram status message while installation runs, instead of sending a new Telegram message for every log line. Log lines are timestamped in West Africa Time (WAT), and the display keeps a rolling tail of recent output. API tokens and the generated Wings configuration are deliberately excluded from the visible log. The installer also detects Fly.io/container environments without systemd and stops with a clear explanation.

This is still not a fully verified turnkey Pterodactyl deployment. The existing provisioning code must be validated against the target distro and Panel release. Egg import (Python Engine and NODE JS) and end-to-end Wings heartbeat verification remain incomplete. Do not use it on production hosts until the entire flow has been tested on a disposable, full Ubuntu/Debian VPS.

Supported OS targets in this bundle: Ubuntu 20.04, 22.04, 24.04 and Debian 11, 12, 13. Ubuntu 20.04 and Debian 11 use the external PHP 8.3 package repositories because their stock repositories are older; these are legacy OS releases and should be upgraded where possible. Wings requires Docker-capable virtualization; OpenVZ/LXC environments may not support it. Public A records for panel and node domains must exist before certificate issuance. Required inbound ports typically include 80, 443, 8080, 2022 and the game allocations range.

One VPS is intended to host both Panel and Wings. This software makes no claim that an installation is complete until end-to-end checks are added and passed.


### API-token workflow clarification
Users should never be asked to provide an existing Panel or API token. However, do not assume the current internal Sanctum token is an Application API credential: the API-key generation/authentication path still requires correction and validation against the installed Panel release before the Application API stage can be considered complete.


### Resource checks

The installer no longer enforces a minimum RAM or free-disk threshold. It logs warnings and attempts the installation on any supported OS/architecture. Very small filesystems or low-memory VPSs can still fail naturally during package installation or service startup; disabling the preflight gate cannot create additional resources. Node capacity is based on detected resources rather than advertising a fixed minimum.


## Toyin Cloud Fly Machine support

The installer recognizes the current Toyin Cloud Ubuntu 24.04 image (Supervisor, PHP 8.3, Composer, MariaDB, Redis, PHP-FPM and Nginx). On that image it installs the Panel into `/data/pterodactyl`, keeps the Panel database in the preconfigured persistent MariaDB data directory, configures Nginx for Fly edge TLS termination, and manages the queue worker with Supervisor rather than systemd.

**Important limitation:** Fly Machines are container-based. This path installs and verifies the Panel runtime only. It does not install or claim a working Wings node, Docker daemon, allocations, or eggs. Fly Machines do not expose the host Docker daemon/kernel capabilities required for a normal Wings deployment. The bot reports this as a Panel-only installation, never as full Panel + Wings success. Use a conventional Ubuntu/Debian VPS with systemd and Docker daemon access for Wings.


## Bundled Python + Node.js files (single ZIP)

The project ZIP now includes these companion files in the project root:

- `app.py` — Python preflight/diagnostics utility; checks OS, Node.js, Python, PHP, Docker, systemd and validates the egg JSON files.
- `requirements.txt` — Python dependency manifest (standard library only; no pip packages required).
- `import.php` — validates the bundled egg JSON files and prints the Pterodactyl import instructions.
- `python.json` — Python egg definition.
- `nodejs.json` — Node.js egg definition.
- `.blueprint` — small bundle manifest.

Import the eggs in Pterodactyl Admin → Nests → Import Egg. Upload `python.json` and `nodejs.json` separately. The PHP helper is a validator; it does not bypass Panel authentication or automatically import eggs.

## OS support note

The requested Ubuntu 20.04 and Debian 11 targets are legacy releases. The installer configures PHP 8.3 from Ondřej (Ubuntu) / Sury (Debian) repositories on those releases. Ubuntu 22.04/24.04 and Debian 12/13 are preferred. The bot's provisioning path requires a conventional root SSH VPS with systemd and Docker support; container-only platforms such as Fly Machines cannot run Wings.
