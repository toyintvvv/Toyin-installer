# Single-process Telegram polling worker; usable on Railway and Render.
FROM node:20-bookworm-slim

ENV NODE_ENV=production \
    DATABASE_PATH=/data/database.json
WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund \
    && apt-get update \
    && apt-get install -y --no-install-recommends gosu \
    && rm -rf /var/lib/apt/lists/*

COPY src ./src
COPY README.md ./README.md

RUN mkdir -p /data /var/data \
    && chown -R node:node /app /data /var/data

# A mounted Railway/Render volume may be root-owned. Fix its ownership before
# dropping privileges and starting the long-polling bot.
CMD ["sh", "-c", "mkdir -p /data /var/data && chown -R node:node /data /var/data && exec gosu node node src/index.js"]
