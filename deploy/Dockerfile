FROM node:26-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY src/server ./src/server
COPY src/shared ./src/shared
# Adlandırılmış birim bu klasörün sahibini devralır.
RUN mkdir /data && chown node:node /data && chmod 700 /data
USER node
CMD ["node", "src/server/index.ts"]
