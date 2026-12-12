## Version 2.2.9 update

See `UPDATE-2.2.9-API-KEY-AND-FLY-WINGS-PERSISTENCE.txt` for the API-key bootstrap and persistent Fly Wings configuration-path fixes.

# TOYIN PANEL INSTALLER BOT

Independent Telegram bot project. Node.js 20+, no native SQLite modules.

## Setup
1. Install Node.js 20 or newer.
2. Copy `.env` and replace `BOT_TOKEN` with a newly generated token from @BotFather. If a previous token was shared in chat, revoke it first.
3. `npm install`
4. `npm start`

## Provisioning behaviour and limits
The bot edits one Telegram status message while installation runs, keeps the latest three timestamped lines, and avoids logging passwords, API tokens or Wings configuration. SSH credentials are encrypted in the bot's local JSON database. SSH host keys are pinned on first successful authorization and checked on later connections; a changed host key is rejected.

The Pterodactyl path pins Panel v1.15.3 and Wings v1.13.6 because this build uses the 1.x Application API and Nest/Egg schema; it installs the Panel, creates a least-privilege temporary Application API key, creates a location and node, adds the configured allocations (a broad range on conventional VPSs or three explicitly mapped ports on Fly), generates the node-specific Wings configuration, and starts Wings. On conventional systemd VPSs Wings runs as a systemd service. On the M•Toyin Cloud image Wings runs under Supervisor because that guest does not boot systemd. The temporary API key is deleted after provisioning.

The installer shallow-clones the official `pterodactyl/game-eggs`, `pterodactyl/generic-eggs`, and `pterodactyl/application-eggs` GitHub repositories over HTTPS, verifies each clone’s Git remote origin, validates PTDL_v1/PTDL_v2 JSON, converts legacy PTDL_v1 Docker image definitions using the same compatibility rules as Pterodactyl 1.15, and imports eggs, variables, startup/configuration data, and Docker image references into the Panel. Egg install scripts are stored as configuration and are not executed during import; they run only if an administrator later creates a server using that egg. Docker images are registered with each egg and Wings pulls the selected image when a server is installed or first started; the bot does not pre-download hundreds of large images onto the node. Review an egg’s install script and image source before production use.

The Pelican path invokes Pelican's official production installer on supported conventional systemd VPS hosts. Pelican node/Wings auto-configuration is not yet included. The Fly Machine profile is Pterodactyl-focused; it is not certified for Pelican Wings.

## Fly Machine compatibility
For Fly Machines, the installer now bootstraps the Ubuntu 22.04/24.04 runtime over the existing SSH session: it installs the Panel prerequisites and Docker Engine, stores MariaDB and Docker data on the attached `/data` volume, and starts and manages MariaDB, Redis, Nginx, PHP-FPM, cron and dockerd through Supervisor rather than systemd; it explicitly starts supervisord when the Fly guest has not started it. PHP 8.3 is installed from the Ubuntu archive or the Ondrej PHP PPA when Ubuntu 22.04 lacks it. It then runs live Docker daemon, test-container, official Pterodactyl image-pull, bridge-network, privileged-container and cgroup checks. Only when every required check passes does it create the Pterodactyl node, mapped allocations and Wings service under Supervisor. It then probes the Wings API through the guest HTTPS reverse proxy and fails rather than treating a running process/socket alone as success. If a check fails, the Panel may still finish installing, but the bot clearly reports that Wings/game hosting was not enabled. Fly Machines do not provide a conventional systemd/KVM VPS environment. Docker-in-Fly is attempted as a daemon inside the machine, but support depends on the machine's actual kernel, cgroup, privilege and network capabilities; the installer does not assume it works. A successful Wings process check is not proof that every game egg works.

The Cloud machine publishes public SSH 22 → guest 2222, HTTP 80, HTTPS 443 (also reverse-proxying the internal Wings API on 8080), SFTP 2022, and TCP/UDP game allocations. Fly exposes only three explicitly mapped game ports in this profile: `19132`, `25565`, and `27015`, each on TCP and UDP. The Cloud machine passes its exact RAM and game-port configuration to the guest; the Installer Bot reads `TOYIN_VPS_GAME_PORTS` automatically. `FLY_ALLOCATION_PORTS` is an optional bot-side override. Fly port-range forwarding sends multiple public ports to one internal port; that is not a valid one-to-one mapping for separate Wings game allocations. Full game catalogs need a conventional VPS with direct public port access. For domain mode, ensure panel and node DNS A records point to the machine; DNS propagation failures are warnings and do not block the install. IP-only mode installs the Fly Panel over HTTP, but this Fly profile does not claim Wings readiness unless a separately reachable daemon endpoint is configured. Let’s Encrypt is attempted first; if DNS/port 80 validation or rate limits block issuance, a short-lived self-signed certificate is generated so installation can continue, and the bot explicitly warns that browsers will not trust it. Fix DNS/port 80 and rerun Certbot to obtain a public certificate.

## Supported OS targets
Pterodactyl: Ubuntu 22.04/24.04/26.04 or Debian 12/13. Pelican: supported Ubuntu/Debian systemd hosts per its official installer. Root SSH is required. Public DNS is recommended for HTTPS; IP-only HTTP is supported for Pterodactyl on conventional VPSs. Conventional VPS nodes should expose Docker, cgroups, networking, and the required inbound ports. The Fly profile uses Supervisor instead of systemd and remains capability-gated.

## Production acceptance still required
Static checks and successful SSH provisioning do not prove a real hosting platform. Before accepting customer workloads, test the deployed build with a disposable VPS: sign in to the Panel, confirm the node shows healthy/connected, create a test Minecraft or generic Node.js server, verify install/start/stop/console/SFTP, test a real TCP and UDP allocation from an external network, reboot the machine and confirm Docker/Wings restart, then verify persistent server files and backups. Do not advertise production game hosting until these checks pass.

## Fresh-server behaviour (2.2.4)

This package is intended for a newly created VPS/M•Toyin Cloud machine. On a clean machine it creates the persistent `/data` directories, installs the Panel and its dependencies, initializes the `pterodactyl` database, creates the administrator, and then provisions Location ID 1, `Node-1`, allocations, Wings, and the official egg catalog. It does not require or modify the M•Toyin Cloud GitHub Actions workflow.

The installer is also retry-safe: it does not wipe an existing Panel directory or drop an existing `pterodactyl` database on retries. If you deliberately want to reset an already-used machine, back up the `/data` volume first and perform an explicit data reset; do not assume reinstalling the bot clears the Panel database or Wings server volumes.

Panel and Wings prompts accept either DNS hostnames or the VPS public IPv4. DNS hostnames use HTTPS; IP-only mode uses HTTP. Use a DNS hostname for both Panel and Wings on Fly if you want the Fly reverse-proxy Wings path; Fly IP-only mode installs the Panel but intentionally reports Wings as not enabled because a public direct Wings daemon port is not guaranteed by the current Fly port map.

## SSH connection diagnostics (updated build)
The installer uses ssh2 directly without a separate TCP probe. If the server closes before its banner, verify the entered port is the VPS `sshd` port (normally 22), that the provider firewall permits inbound SSH from the bot host, and that the SSH daemon is running. Do not enter a panel URL, HTTP port 80/443, or a Fly private address that is not routable from the bot host. SSH authorization establishes one TCP socket and hands that same socket to ssh2 (no disposable probe/second-connect race), retries within a 60-second overall deadline, supports password and password-based keyboard-interactive authentication, uses SSH keepalives, and reports TCP, banner, handshake and credential failures separately. Passwords are not written to logs.


## M•Toyin Cloud machine defaults

For M•Toyin Cloud machines, enter the actual SSH username and public SSH port shown by the machine setup (commonly `root` and `22`). The machine image may listen on guest port `2222` while the provider maps public TCP port `22` to it; use the public port from the machine details.

### Single authenticated SSH session
Press **Install Panel** and enter VPS IPv4, SSH port, username, and password. The bot authenticates once, keeps that same SSH2 client in memory while you choose Pterodactyl or Pelican and enter the panel details, then passes that exact client to the provisioner. The provisioner refuses to create a replacement SSH connection if the original client is missing or disconnected. The session closes on completion, failure, or `/cancel`. SSH passwords are not saved to the bot database; if the bot process restarts before installation begins, start the flow again. This is a single-process in-memory session, so deploy only one bot instance for the token.

## Live Docker and Wings capability checks

The installer runs Docker daemon/socket, test-container, network and privileged-container checks and confirms it can pull the official `ghcr.io/pterodactyl/yolks:debian` image before creating a Wings node. On success it configures the node and Wings service, and synchronizes verified eggs from the official Pterodactyl catalog. The external Panel-to-Wings control path and a real server start must still be accepted on a live deployment.


## Railway deployment

Deploy this repository as a single Railway service using the included Dockerfile. Set `BOT_TOKEN`, `OWNER_ID`, a long stable `CREDENTIALS_SECRET`, and `DATABASE_PATH=/data/database.json`. Attach a Railway Volume mounted at `/data` so saved access lists, encrypted VPS authorizations, and bot state survive redeploys. Keep exactly one replica because the bot uses Telegram long polling and an in-memory one-SSH installation session. Railway runs the bot process; the Panel and Wings are installed remotely on the authorized VPS. No public HTTP port is required for Telegram polling.

## Render deployment

This repository includes a Dockerfile and `render.yaml` for a single-instance Render Background Worker. Follow `RENDER-DEPLOYMENT.md`. The Render Blueprint attaches a persistent disk at `/var/data` and stores the bot database at `/var/data/database.json`. A persistent disk requires a paid Render service. Keep `CREDENTIALS_SECRET` stable so encrypted VPS authorizations remain readable. Run only one instance of this bot token.


## Update 2.1.0 — fresh install and address handling

The Panel and Wings address prompts are independent. Enter a DNS hostname in each prompt for HTTPS, or leave the prompt empty / send `/skip` at both prompts to use the authorized VPS public IPv4 for both over HTTP. The installer strips an optional `http://` or `https://` prefix. Mixed domain/IP mode is rejected to avoid mismatched TLS and daemon settings.

DNS lookup failure is now a warning, not an early validation failure. For domain mode, the installer attempts Let’s Encrypt and creates a temporary self-signed certificate if issuance fails. Panel Application API provisioning is performed against the local Panel listener with the requested Host/SNI name, so it does not depend on public DNS propagation. External access and Wings heartbeat still require correct DNS and reachable ports.

The fresh Pterodactyl path clears the Panel application directory and drops only the `pterodactyl` database, then recreates the Panel, database schema, administrator, location, node, allocations, temporary API key and Wings configuration. It sets `APP_ENVIRONMENT_ONLY=false`, enforces the user-entered `APP_URL`, creates/verifies `public/storage`, and keeps the single authenticated SSH connection for the complete run. It does not erase the entire `/data` volume or unrelated MariaDB databases.

On a conventional VPS, IP-only mode configures the Panel at `http://PUBLIC_IP` and Wings at `http://PUBLIC_IP:8080`; TCP 8080 must be reachable. On the current Fly profile, IP-only mode installs the Panel over HTTP but reports Wings as not enabled because the published port map does not guarantee direct public access to Wings on 8080. Use DNS hostnames for both addresses on Fly to use its HTTPS reverse-proxy route.


## 2.2.2 — Automatic location, Node-1 and server-ready allocations

- Creates or verifies Panel location ID 1 before node provisioning.
- Creates or updates the node as `Node-1`, using the requested Wings hostname, HTTPS on public port 443, SFTP port 2022, and persistent `/data/wings/volumes`.
- Creates Fly-mapped TCP/UDP allocations and verifies that at least one unassigned allocation exists before reporting the node ready.
- Imports and verifies the `Bots` nest with `Python Engine` and `NODE JS`; pulls Python 3.13 and Node.js 24 images.
- Does not claim external game-port/SFTP readiness until the Fly service mappings are tested from outside the machine.

## 2.2.0 — Fly Wings reverse-proxy and Bots eggs

- Fly Machines require a separate Wings DNS hostname from the Panel hostname.
- Obtains independent Let's Encrypt certificates for the Panel and Wings hostnames.
- Configures the Panel node as HTTPS on public port 443 behind the Nginx reverse proxy.
- Runs Wings under Supervisor, with its internal API on 0.0.0.0:8080 and API TLS disabled behind Nginx.
- Persists Wings configuration, logs, volumes, archives, backups and temporary files under `/data/wings`.
- Automatically imports the official generic Python and Node.js eggs into a `Bots` nest as `Python Engine` and `NODE JS`, with Python 3.13 and Node.js 24 selected as the default images.
- Verifies both Bots eggs and pre-pulls their runtime images before reporting successful provisioning.
- Keeps the Fly profile's explicitly mapped game-port limitations visible; successful API startup is not a claim that every game port or SFTP route is externally reachable.


## Optional services (2.2.5)

SMTP/mail delivery and the Laravel queue worker are not installation blockers. The installer creates the queue worker configuration and attempts to start it, but if `pteroq` is not RUNNING it logs a warning and continues. Panel setup, Wings, node/location, allocations, and egg import remain separately verified. A queue worker warning does not mean SMTP or Panel setup failed; the owner can configure mail and queue delivery later. Core requirements such as database migrations, a reachable Panel, Docker/Wings prerequisites, valid DNS/TLS for Wings, and real exposed allocation ports are still enforced where required.

## TOYIN Cloud resource detection (2.2.6)

The installer uses the same already-authorized SSH session; no Fly.io API token or separate Fly account connection is requested. It reads TOYIN Cloud machine environment values when present (`TOYIN_VPS_MEMORY_MB`, `TOYIN_VPS_DISK_GB`, and `TOYIN_VPS_CPU_COUNT`), then checks Linux cgroup limits and guest-visible `/proc/meminfo`/CPU information as fallbacks. For the persistent `/data` volume it reads filesystem total capacity, used space, and free space separately; the Pterodactyl node disk limit is based on total capacity minus a safety reserve, never on free space. The bot reports the source of RAM information and the `/data` used/free figures. When Cloud allocation metadata is unavailable, guest-visible RAM is explicitly treated as a fallback and is not represented as provider-verified allocation. Conventional VPS root-disk sizing likewise uses filesystem total capacity rather than free space. The Cloud GitHub Actions workflow is not changed by this installer update.
