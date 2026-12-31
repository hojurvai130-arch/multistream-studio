FROM node:20-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./
COPY public ./public
# Optional: uncomment after adding logo.png next to this Dockerfile
# COPY logo.png ./
ENV PORT=8080
EXPOSE 8080
CMD ["node", "server.js"]
