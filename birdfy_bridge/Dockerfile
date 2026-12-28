FROM node:22-alpine

ARG BUILD_VERSION=dev
ARG BUILD_ARCH=unknown

RUN apk add --no-cache ffmpeg

WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY src ./src

LABEL \
  io.hass.version="${BUILD_VERSION}" \
  io.hass.type="app" \
  io.hass.arch="${BUILD_ARCH}"

CMD ["node", "src/ha.js"]
