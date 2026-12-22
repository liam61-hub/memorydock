# MemoryDock single-process server image.

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY admin ./admin
RUN npm run build:admin && npm run build

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production MEMORYDOCK_HOME=/data
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
RUN install -d -m 0700 -o node -g node /data
USER node

VOLUME /data
EXPOSE 40889
CMD ["node", "dist/index.js"]
