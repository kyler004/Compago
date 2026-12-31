FROM node:22-alpine AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable

FROM base AS builder
WORKDIR /app
COPY pnpm-lock.yaml* pnpm-workspace.yaml package.json turbo.json tsconfig.base.json ./
COPY packages/schema-engine/package.json packages/schema-engine/package.json
COPY packages/api-contracts/package.json packages/api-contracts/package.json
COPY packages/db/package.json packages/db/package.json
COPY apps/worker/package.json apps/worker/package.json
RUN pnpm install --frozen-lockfile --filter @compago/worker...
COPY packages/schema-engine packages/schema-engine
COPY packages/api-contracts packages/api-contracts
COPY packages/db packages/db
COPY apps/worker apps/worker
RUN pnpm --filter @compago/db db:generate && pnpm --filter @compago/worker... build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup -S compago && adduser -S compago -G compago
COPY --from=builder /app /app
USER compago
CMD ["node", "apps/worker/dist/main.js"]
