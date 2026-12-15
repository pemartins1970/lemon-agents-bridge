# Build from the repository root:
#   docker build -f relay/Dockerfile -t lemon-agents-bridge .
#   docker run -e RELAY_TOKEN=<strong-token> -p 8787:8787 lemon-agents-bridge
FROM node:20-alpine

WORKDIR /app
ENV NODE_ENV=production PORT=8787

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY relay ./relay

EXPOSE 8787
USER node
CMD ["node", "relay/server.js"]
