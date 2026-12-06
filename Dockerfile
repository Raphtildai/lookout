FROM node:20-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
ENV NODE_ENV=production PORT=8788
EXPOSE 8788
VOLUME ["/app/data"]
CMD ["npx", "tsx", "hub/index.ts"]
