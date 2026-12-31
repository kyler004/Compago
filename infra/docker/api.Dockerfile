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
COPY apps/api/package.json apps/api/package.json
RUN pnpm install --frozen-lockfile --filter @compago/api...
COPY packages/schema-engine packages/schema-engine
COPY packages/api-contracts packages/api-contracts
COPY packages/db packages/db
COPY apps/api apps/api
RUN pnpm --filter @compago/db db:generate && pnpm --filter @compago/api... build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup -S compago && adduser -S compago -G compago
COPY --from=builder /app /app
USER compago
EXPOSE 3000
CMD ["node", "apps/api/dist/main.js"]
