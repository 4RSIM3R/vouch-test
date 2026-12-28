# Both stages are Alpine (musl), so node_modules can be copied from one to the other.

FROM oven/bun:1-alpine AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1-alpine AS builder
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
# Explicit paths, not `COPY . .`: a local .env must never end up in an image layer.
COPY tsconfig.json vite.config.ts react-router.config.ts ./
COPY app ./app
COPY public ./public
RUN bun run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
COPY ./package.json ./
COPY --from=deps /app/node_modules /app/node_modules
COPY --from=builder /app/build /app/build
# GET /api/sample reads these at runtime, relative to the working directory.
COPY ./data /app/data
USER node
EXPOSE 3000
CMD ["./node_modules/.bin/react-router-serve", "./build/server/index.js"]
