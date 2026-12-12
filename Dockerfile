# Render Background Worker — Telegram polling bot
FROM node:20-bookworm-slim

ENV NODE_ENV=production \
    DATABASE_PATH=/var/data/database.json
WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src
COPY README.md ./README.md

# Render mounts its persistent disk at /var/data.
RUN mkdir -p /var/data && chown -R node:node /app /var/data
USER node
CMD ["node", "src/index.js"]
