# Dùng base image đã cài sẵn Google Chrome và đủ thư viện Linux
FROM ghcr.io/puppeteer/puppeteer:latest

USER root

# Cài đặt curl (Coolify Healthcheck), dumb-init (dọn zombie Chrome), fontconfig & Noto Color Emoji
RUN apt-get update && apt-get install -y --no-install-recommends curl dumb-init fontconfig fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

# Cài sẵn font tiếng Việt Be Vietnam Pro (400-900) để render sắc nét ngay cả khi offline/CDN chậm
RUN mkdir -p /usr/share/fonts/truetype/be-vietnam-pro && \
    for w in Regular Medium SemiBold Bold ExtraBold Black Italic BoldItalic; do \
      curl -fsSL --max-time 15 "https://raw.githubusercontent.com/google/fonts/main/ofl/bevietnampro/BeVietnamPro-${w}.ttf" \
        -o "/usr/share/fonts/truetype/be-vietnam-pro/BeVietnamPro-${w}.ttf" || true; \
    done && \
    fc-cache -f || true

# Ép hệ thống ưu tiên phân giải IPv4 để tránh lỗi net::ERR_CONNECTION_REFUSED với Cloudflare / IPv6
RUN echo "precedence ::ffff:0:0/96 100" >> /etc/gai.conf

WORKDIR /usr/src/app

# Copy cấu hình package và puppeteer
COPY package*.json .puppeteerrc.cjs ./
RUN npm install --only=production
RUN npx puppeteer browsers install chrome

# Copy toàn bộ mã nguồn
COPY . .

# Chuyển quyền thư mục app (bao gồm cả .cache/puppeteer) cho pptruser
RUN chown -R pptruser:pptruser /usr/src/app
USER pptruser

ENV NODE_OPTIONS="--max-old-space-size=512"
EXPOSE 3000

# Dùng dumb-init làm PID 1 để forward SIGTERM và dọn sạch zombie Chromium
ENTRYPOINT ["/usr/bin/dumb-init", "--"]
CMD ["node", "server.js"]
