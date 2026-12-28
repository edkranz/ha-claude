FROM node:24-trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git openssh-client ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
# Claude Code itself runs on the Mac, so its large optional packages stay out.
RUN npm ci --omit=dev --omit=optional --no-audit --no-fund && npm cache clean --force
COPY src ./src
COPY public ./public
ENV NODE_ENV=production
CMD ["node", "--no-warnings", "src/main.js"]
