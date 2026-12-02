# One image for every service; the SERVICES env var picks which one a container runs.
# Multi-stage: compile TypeScript in a build stage, ship only JS + production deps.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY migrations ./migrations
COPY public ./public
# Don't run as root inside the container.
USER node
# Readiness is what orchestrators should gate traffic on; liveness is /healthz.
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s CMD node -e "fetch('http://localhost:'+(process.env.HEALTH_PORT||3010)+'/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# exec form: node is PID 1 and receives SIGTERM directly (graceful shutdown works).
CMD ["node", "--enable-source-maps", "dist/main.js"]
