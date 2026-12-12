# TOYIN PANEL INSTALLER BOT

Independent Telegram bot project. Node.js 20+, no native SQLite modules.

## Setup
1. Install Node.js 20 or newer.
2. Copy `.env` and replace `BOT_TOKEN` with a newly generated token from @BotFather. If a previous token was shared in chat, revoke it first.
3. `npm install`
4. `npm start`

## Provisioning behaviour and limits
The bot edits one Telegram status message while installation runs, keeps the latest three timestamped lines, and avoids logging passwords, API tokens or Wings configuration. When the user presses Install Panel, the bot collects the VPS public IPv4, SSH port (default 22), username (default root), and SSH password. It authenticates first and reuses that exact live SSH connection for the selected Pterodactyl or Pelican installation; it does not persist the SSH password or require a separate /authorize step. SSH host keys are pinned for the lifetime of that authenticated connection; a changed host key during connection setup is rejected.

The Pterodactyl path pins Panel v1.15.3 and Wings v1.13.6 because this build uses the 1.x Application API and Nest/Egg schema; it installs the Panel, creates a least-privilege temporary Application API key, creates a location and node, adds the configured allocations (a broad range on conventional VPSs or three explicitly mapped ports on Fly), generates the node-specific Wings configuration, and starts Wings. On conventional systemd VPSs Wings runs as a systemd service. On the M•Toyin Cloud image Wings runs under Supervisor because that guest does not boot systemd. The temporary API key is deleted after provisioning.

The installer shallow-clones the official `pterodactyl/game-eggs`, `pterodactyl/generic-eggs`, and `pterodactyl/application-eggs` GitHub repositories over HTTPS, verifies each clone’s Git remote origin, validates PTDL_v1/PTDL_v2 JSON, converts legacy PTDL_v1 Docker image definitions using the same compatibility rules as Pterodactyl 1.15, and imports eggs, variables, startup/configuration data, and Docker image references into the Panel. Egg install scripts are stored as configuration and are not executed during import; they run only if an administrator later creates a server using that egg. Docker images are registered with each egg and Wings pulls the selected image when a server is installed or first started; the bot does not pre-download hundreds of large images onto the node. Review an egg’s install script and image source before production use.

The Pelican path invokes Pelican's official production installer on supported conventional systemd VPS hosts. Pelican node/Wings auto-configuration is not yet included. The Fly Machine profile is Pterodactyl-focused; it is not certified for Pelican Wings.

## Fly Machine compatibility
The Toyin Cloud image now includes Docker Engine, launched under Supervisor with persistent Docker data at `/data/docker`. The Installer Bot runs live Docker daemon, test-container, network and privileged-container checks. If all pass, it creates the Pterodactyl node and Wings service under Supervisor. If checks fail, the Panel can still install but Wings is not enabled. Fly Machines are not KVM guests and do not support nested KVM; some game workloads may need kernel or networking features that Fly does not expose. A successful Wings process check is not proof that every game egg works.

The Cloud machine publishes public SSH 22 → guest 2222, HTTP 80, HTTPS 443 (also reverse-proxying the internal Wings API on 8080), SFTP 2022, and TCP/UDP game allocations. Fly exposes only three explicitly mapped game ports in this profile: `19132`, `25565`, and `27015`, each on TCP and UDP. The Cloud machine passes its exact RAM and game-port configuration to the guest; the Installer Bot reads `TOYIN_VPS_GAME_PORTS` automatically. `FLY_ALLOCATION_PORTS` is an optional bot-side override. Fly port-range forwarding sends multiple public ports to one internal port; that is not a valid one-to-one mapping for separate Wings game allocations. Full game catalogs need a conventional VPS with direct public port access. Ensure panel and node DNS A records point to the machine and that your Fly organization permits the required services and ports.

## Supported OS targets
Pterodactyl: Ubuntu 22.04/24.04/26.04 or Debian 12/13. Pelican: supported Ubuntu/Debian systemd hosts per its official installer. Root SSH and public DNS are required. Conventional VPS nodes should expose Docker, cgroups, networking, and the required inbound ports. The Fly profile uses Supervisor instead of systemd and remains capability-gated.

## Production acceptance still required
Static checks and successful SSH provisioning do not prove a real hosting platform. Before accepting customer workloads, test the deployed build with a disposable VPS: sign in to the Panel, confirm the node shows healthy/connected, create a test Minecraft or generic Node.js server, verify install/start/stop/console/SFTP, test a real TCP and UDP allocation from an external network, reboot the machine and confirm Docker/Wings restart, then verify persistent server files and backups. Do not advertise production game hosting until these checks pass.

## SSH connection diagnostics (updated build)
The installer connects directly with ssh2 (no separate TCP probe), retries within a 60-second overall deadline, supports password and password-based keyboard-interactive authentication, uses 10-second SSH keepalives with a 60-interval tolerance while the user completes the installer form, and reports banner, handshake and credential failures separately. The same authenticated socket is passed into the provisioning functions, avoiding a second SSH login between authorization and installation. If the SSH server closes before sending its banner, check the public IP, mapped public SSH port, provider firewall and the VPS sshd listener. Do not enter a panel URL, HTTP port 80/443, or an unroutable private address. Passwords are not written to logs or the bot database.


## M•Toyin Cloud machine defaults

For M•Toyin Cloud machines, enter the actual SSH username and public SSH port shown by the machine setup (commonly `root` and `22`). The machine image may listen on guest port `2222` while the provider maps public TCP port `22` to it; use the public port from the machine details.

### Install flow
Press `🚀 Install Panel` (or send `/install`) and enter the public VPS IPv4, SSH port, SSH username and password. Port defaults to `22` and username defaults to `root` if left blank. After authentication, choose Pterodactyl or Pelican and complete the panel details. The same authenticated SSH session is reused for the entire installation. Use `/cancel` to close the session. The SSH password is held only in memory during authentication and is not saved. A Render restart during an installation will end the in-memory SSH session; start the install again after the service is back.


## Live Docker and Wings capability checks

The installer runs Docker daemon/socket, test-container, network and privileged-container checks and confirms it can pull the official `ghcr.io/pterodactyl/yolks:debian` image before creating a Wings node. On success it configures the node and Wings service, and synchronizes verified eggs from the official Pterodactyl catalog. The external Panel-to-Wings control path and a real server start must still be accepted on a live deployment.


## Render deployment

This repository includes a Dockerfile and `render.yaml` for a single-instance Render Background Worker. Follow `RENDER-DEPLOYMENT.md`. The Render Blueprint attaches a persistent disk at `/var/data` and stores the bot database at `/var/data/database.json`. A persistent disk requires a paid Render service. `CREDENTIALS_SECRET` remains in the deployment template for compatibility with older encrypted VPS records; the new install flow does not save new SSH passwords. Run only one instance of this bot token.
