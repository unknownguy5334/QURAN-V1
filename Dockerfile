ARG BASE_IMAGE=us-central1-docker.pkg.dev/quran-v1-519400/cloud-run-source-deploy/quran-v1-base:latest
FROM ${BASE_IMAGE}

WORKDIR /app
COPY package*.json ./
RUN npm install --no-audit --no-fund
COPY . .

# Optional build-time key (server also injects runtime VITE_QURANLAB_KEY into served index.html)
ARG VITE_QURANLAB_KEY=""
ENV VITE_QURANLAB_KEY=${VITE_QURANLAB_KEY}
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

EXPOSE 3000
CMD ["npm", "start"]
