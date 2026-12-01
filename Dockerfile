# Cloud Run image: a single bundled file on a distroless base
# (no shell, no package manager, runs as non-root).
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY src ./src
RUN npm run build

FROM gcr.io/distroless/nodejs22-debian12:nonroot
WORKDIR /app
COPY --from=build /app/dist/server.mjs ./server.mjs
ENV NODE_ENV=production PORT=8080
EXPOSE 8080
CMD ["server.mjs"]
