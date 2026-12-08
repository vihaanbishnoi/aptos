# Build the dashboard, then serve it with nginx, which also load-balances /api across both replicas.
FROM node:22-alpine AS build
WORKDIR /dash
COPY dashboard/package*.json ./
RUN npm ci
COPY dashboard/ ./
RUN npm run build

FROM nginx:1.27-alpine
COPY nginx/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /dash/dist /usr/share/nginx/html
