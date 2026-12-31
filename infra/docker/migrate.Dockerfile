FROM node:22-alpine
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable
WORKDIR /app
COPY pnpm-lock.yaml* pnpm-workspace.yaml package.json ./
COPY packages/db/package.json packages/db/package.json
RUN pnpm install --frozen-lockfile --filter @compago/db...
COPY packages/db packages/db
RUN addgroup -S compago && adduser -S compago -G compago && chown -R compago:compago /app
USER compago
CMD ["pnpm", "--filter", "@compago/db", "db:migrate:deploy"]
