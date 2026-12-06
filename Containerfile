# Second Ear — runtime image (TypeScript runs via tsx, same as `pnpm start`).
# Build:  podman build -t localhost/second-ear:latest .
# Secrets (TWILIO_AUTH_TOKEN, ANTHROPIC_API_KEY) are NEVER baked in: inject at run time (podman secret).
FROM docker.io/library/node:26-slim

# Node >= 25 no longer bundles corepack; pin the pnpm version used to create pnpm-lock.yaml.
RUN npm install -g pnpm@11.7.0 && npm cache clean --force

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Full install (tsx is a devDependency and is the runtime); lockfile must match package.json.
RUN pnpm install --frozen-lockfile && pnpm store prune

COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts

# Kill switch flag file lives on a mountable dir: touch /app/data/.second-ear-disabled to stop new calls.
RUN mkdir -p /app/data && chown node:node /app/data
ENV NODE_ENV=production \
    PORT=3100 \
    KILL_SWITCH_FILE=/app/data/.second-ear-disabled

USER node
EXPOSE 3100

# node:*-slim has no curl/wget: probe /health with Node's built-in fetch.
# NOTE: `podman build` writes OCI images by default, which DROP this HEALTHCHECK. The health check
# that actually runs on the server is HealthCmd in deploy/second-ear.container; this one only
# applies to `--format docker` builds.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3100)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

CMD ["node_modules/.bin/tsx", "src/server.ts"]
