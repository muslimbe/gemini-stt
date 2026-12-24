FROM node:24-alpine

RUN apk add --no-cache ffmpeg python3

# yt-dlp for YouTube links, with the scripts it runs on node for YouTube's
# player challenges ([default]) and the plugin that fetches PO tokens from the
# `pot` service. The plugin's version must match the pot image in
# docker-compose.yml. YouTube changes often: when downloads break, raise
# YTDLP_VERSION to the newest release (pypi.org/project/yt-dlp) and rebuild.
ARG YTDLP_VERSION=2026.12.12
ARG POT_VERSION=2.0.2
RUN python3 -m venv /opt/yt-dlp \
  && /opt/yt-dlp/bin/pip install --no-cache-dir "yt-dlp[default]==${YTDLP_VERSION}" "bgutil-ytdlp-pot-provider==${POT_VERSION}" \
  && ln -s /opt/yt-dlp/bin/yt-dlp /usr/local/bin/yt-dlp

WORKDIR /app

# Install deps first so code changes don't invalidate this layer.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src

# The bot's allowlist and the Gemini costs live here; a named volume mounted on either inherits this owner.
RUN mkdir data usage && chown node:node data usage

USER node

# The MCP server; the bot service overrides this with src/bot.js.
CMD ["node", "src/server.js"]
