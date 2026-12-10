# Upstream references and compatibility decisions

## Official Pterodactyl sources

- Panel 1.x release: https://github.com/pterodactyl/panel/releases/tag/v1.15.3
- Wings release: https://github.com/pterodactyl/wings/releases/tag/v1.13.6
- Game eggs: https://github.com/pterodactyl/game-eggs
- Generic eggs (including Node.js, Python, Bun, Deno, Go, Java, Rust and other language runtimes): https://github.com/pterodactyl/generic-eggs
- Application eggs (bots, databases, utilities and other applications): https://github.com/pterodactyl/application-eggs
- Wings installation documentation: https://pterodactyl.io/wings/1.0/installing.html

The installer pins Panel v1.15.3 because its Application API, Node/Nest/Egg models and importer target the stable 1.x schema. Egg image references are registered in the Panel; Wings downloads each selected image from its registry when the corresponding server is installed, rather than pre-pulling the entire catalog. It pins Wings v1.13.6. Egg import clones the three official repositories over HTTPS, checks each Git remote origin, validates PTDL_v1/PTDL_v2 JSON, converts legacy PTDL_v1 image fields using the Panel 1.15 parser rules, and stores install scripts and Docker image mappings as egg metadata. Egg installation scripts are not executed during import; they run later only when an administrator creates a server from an egg.

## Fly.io networking references

- Fly Machines networking: https://fly.io/docs/networking/services/
- Fly UDP services: https://fly.io/docs/networking/udp-and-tcp/

Fly port-range forwarding is not a one-to-one mapping for separate Wings allocations. The Toyin Fly profile therefore uses explicit same-number TCP and UDP mappings for three configurable game ports. UDP needs a dedicated public IPv4. Fly's November 2026 networking update also documents reduced TCP offload for Machines registering UDP services. This is a constrained test/small-node profile, not a replacement for a conventional game-hosting VPS with broad port access.

## User-supplied GitHub references reviewed earlier

- https://github.com/SPW-SL/vps_Status_through_Telegram_BOT
- https://github.com/edomaulana6/Botedo/tree/f8e5dc1f46f25ce4873ce9c72415829f9fa8df90/termux_telegram_bot
- https://github.com/demonzohosting/autoinstallerv1
- https://github.com/byy-nexa/nexa

These were treated as reference implementations, not trusted install scripts. In particular, SSH host-key verification bypasses and password-in-shell-argument patterns were not copied. The installer uses first-use SSH host-key pinning, encrypted stored credentials, short-lived least-privilege Panel API credentials and explicit capability checks instead.
