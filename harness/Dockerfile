# Harness image: mock payment provider, seeder, load and invariant checker.
# Build context is the repo root because the allocation benchmark imports the app's allocator.
FROM node:22-alpine
WORKDIR /repo/harness
COPY harness/package*.json ./
RUN npm ci
COPY harness/ ./
COPY app/src /repo/app/src
CMD ["npx", "tsx", "src/mock-payment.ts"]
