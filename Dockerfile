# Container image for MCP hosts that build a server from a Dockerfile
# (Smithery, Glama, self-hosted gateways). stdio transport on start.
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY index.js ./
COPY src ./src
ENV ARCADE_MCP_CLIENT=docker
CMD ["node", "index.js"]
