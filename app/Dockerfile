FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npx tsc -p tsconfig.json && cp src/schema.sql dist/src/schema.sql

# `docker compose run --build --rm tests` runs the hard-core test suite against the compose Postgres
FROM build AS test
COPY vitest.config.ts ./
COPY test ./test
CMD ["npx", "vitest", "run"]

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
EXPOSE 3000
# exec form: node is PID 1, so `docker kill -s KILL` is a true kill -9 of the server
CMD ["node", "dist/src/server.js"]
