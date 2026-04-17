FROM node:20-bookworm-slim

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY web ./web
COPY README.md CONTEXT.md ./

RUN mkdir -p /app/data

ENV NODE_ENV=production
ENV WEB_PORT=3000
ENV DB_PATH=./data/tracker.db

EXPOSE 3000

CMD ["npm", "run", "watch"]
