FROM node:24-alpine AS deps
WORKDIR /app
RUN npm install --global pnpm@10.34.10
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
RUN pnpm install --frozen-lockfile

FROM deps AS build
COPY apps/api/tsconfig*.json apps/api/
COPY apps/api/src apps/api/src
RUN pnpm build

FROM deps AS production
WORKDIR /prod
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
RUN pnpm install --prod --frozen-lockfile --offline

FROM node:24-alpine AS runtime
WORKDIR /app/apps/api
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
RUN adduser -S -G node nodejs
COPY --from=production /prod/node_modules /app/node_modules
COPY --from=production /prod/apps/api/node_modules ./node_modules
COPY --from=build /app/apps/api/dist ./dist
COPY apps/api/package.json ./
COPY apps/api/migrations ./migrations
USER nodejs
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=4s --start-period=5s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
