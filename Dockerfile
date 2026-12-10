# Railway production container for the Telegram bot
FROM node:20-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

# Install dependencies separately for better Docker layer caching.
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

# Copy application source only after dependencies are installed.
COPY src ./src
COPY README.md ./README.md

# Railway runs this long-lived Telegram polling process.
CMD ["npm", "start"]
