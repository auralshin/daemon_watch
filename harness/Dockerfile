# The whole fork demo in one image: anvil forks mainnet, fork-setup deploys our contracts, the harness serves the UI.
# Build from the repo root so the image gets contracts/ too:
#   docker build -f harness/Dockerfile -t mandate-harness .
#   docker run --init -p 8787:8787 -e MAINNET_RPC_URL=<archive RPC> -e ADMIN_TOKEN=<long random> -e AGENT_TOKEN=<long random> mandate-harness
# Without AGENT_TOKEN, /mcp and /api/execute accept loopback callers only, so they are closed from outside the container,
# and with DRY_RUN=false agent runs from the web need the admin token (the UI asks for it).
# Behind a proxy that appends X-Forwarded-For (Fly, Railway, Render), add -e TRUST_PROXY=true so per-IP limits see real clients.
FROM node:24-trixie-slim AS web
WORKDIR /h/web
COPY harness/web/package.json harness/web/package-lock.json ./
RUN npm ci
COPY harness/web ./
# The app imports the shared sanitizer through the @harness alias (../src).
COPY harness/src/security ../src/security
RUN npx vite build

FROM ghcr.io/foundry-rs/foundry:v1.8.7 AS foundry

# trixie's glibc is new enough for foundry's binaries; the smoke step below fails the build if not.
FROM node:24-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=foundry /usr/local/bin/anvil /usr/local/bin/forge /usr/local/bin/cast /usr/local/bin/
RUN anvil --version && forge --version
WORKDIR /app
RUN chown node:node /app
USER node
COPY --chown=node:node contracts ./contracts
# Compiles and caches solc for the runtime user, so boot needs no compiler download.
RUN cd contracts && forge build
COPY --chown=node:node harness/package.json harness/package-lock.json ./harness/
RUN cd harness && npm ci --omit=dev
COPY --chown=node:node harness/abi ./harness/abi
COPY --chown=node:node harness/deployments ./harness/deployments
COPY --chown=node:node harness/mandate.json ./harness/
COPY --chown=node:node harness/src ./harness/src
COPY --chown=node:node harness/scripts ./harness/scripts
COPY --chown=node:node --from=web /h/web/dist ./harness/web/dist
COPY --chown=node:node dev.sh ./
# Empty ADMIN_TOKEN keeps admin off until the operator passes one; anvil stays on 127.0.0.1 inside the container.
# HOST: the server binds loopback by default, which a published container port cannot reach.
ENV PORT=8787 HOST=0.0.0.0 ADMIN_TOKEN="" DRY_RUN=false HL_MODE=paper
EXPOSE 8787
CMD ["./dev.sh"]
