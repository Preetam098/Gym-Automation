# --- build stage: install deps and compile the Vite bundle ---
FROM node:22 AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY vite.config.js index.html ./
COPY src ./src
COPY public ./public
COPY shared ./shared
RUN npm run build

# --- runtime stage: only production deps + compiled bundle ---
FROM node:22-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server ./server
COPY shared ./shared
COPY --from=build /app/dist ./dist

RUN chown -R node:node /app
USER node

EXPOSE 4173
CMD ["node", "server/index.js"]
