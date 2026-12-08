FROM node:20-slim

RUN apt-get update && apt-get install -y \
    git \
    curl \
    fontconfig \
    fonts-lohit-gujr \
    ca-certificates \
    --no-install-recommends \
    && mkdir -p /usr/share/fonts/truetype/hind-vadodara \
    && curl -fsSL -o /usr/share/fonts/truetype/hind-vadodara/HindVadodara-Bold.ttf "https://github.com/google/fonts/raw/main/ofl/hindvadodara/HindVadodara-Bold.ttf" || true \
    && fc-cache -f \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY . .

EXPOSE 3001
CMD ["node", "server.js"]
