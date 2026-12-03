# wa-mcp in a container: the compiled single-file server + the Codex CLI for AI analysis.
# Data (WhatsApp session, SQLite history) lives in /data; the Codex sign-in in /home/node/.codex. Mount both as volumes.

FROM oven/bun:1.3.14 AS build
WORKDIR /src
COPY package.json bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile
COPY src ./src
COPY scripts ./scripts
RUN bun run scripts/build.ts --target current && cp dist/wa-mcp-linux-* /wa-mcp

FROM node:22.22.0-bookworm-slim
ARG CODEX_VERSION=0.171.0
RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates tzdata \
	&& rm -rf /var/lib/apt/lists/* \
	&& npm install -g @openai/codex@${CODEX_VERSION} \
	&& npm cache clean --force \
	&& mkdir -p /data /home/node/.codex \
	&& chown -R node:node /data /home/node/.codex
COPY --from=build /wa-mcp /usr/local/bin/wa-mcp

USER node
ENV HOME=/home/node \
	WA_MCP_DATA_DIR=/data \
	WA_MCP_HOST=0.0.0.0 \
	WA_MCP_PORT=7777
VOLUME ["/data", "/home/node/.codex"]
EXPOSE 7777
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
	CMD node -e "fetch('http://127.0.0.1:7777/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/local/bin/wa-mcp"]
CMD ["serve", "--no-open"]
