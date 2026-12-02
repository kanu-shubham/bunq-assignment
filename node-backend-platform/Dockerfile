# One image for every service; the command picks which one runs.
FROM node:22-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY src ./src
COPY migrations ./migrations
# Never run as root in a container.
USER node
# Node runs the TypeScript directly (type stripping, Node >= 22.18): no build step.
CMD ["node", "src/services/gateway/main.ts"]
