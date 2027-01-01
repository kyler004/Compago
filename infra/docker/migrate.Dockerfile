FROM node:22-alpine
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@12.21.0 --activate
WORKDIR /app
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/schema-engine/package.json packages/schema-engine/package.json
COPY packages/api-contracts/package.json packages/api-contracts/package.json
COPY packages/db/package.json packages/db/package.json
COPY apps/api/package.json apps/api/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/mobile/package.json apps/mobile/package.json
RUN pnpm install --frozen-lockfile --filter @compago/db...
COPY packages/db packages/db
RUN addgroup -S compago && adduser -S compago -G compago && chown -R compago:compago /app
USER compago
CMD ["pnpm", "--filter", "@compago/db", "db:migrate:deploy"]
