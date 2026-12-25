# 生命树后端：一个进程同时提供 /api/* 接口和 public/ 页面
FROM node:22-slim
WORKDIR /app
COPY server/package.json server/package-lock.json ./
RUN npm install --omit=dev --registry=https://registry.npmmirror.com --no-audit --no-fund
COPY server/ ./
ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080
CMD ["node", "scripts/dev.mjs"]
