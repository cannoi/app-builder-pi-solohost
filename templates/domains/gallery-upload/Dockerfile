FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public
RUN mkdir -p /data/uploads && chown -R node:node /app /data
ENV PORT=8080 HOST=0.0.0.0 DATA_DIR=/data
USER node
EXPOSE 8080
VOLUME ["/data"]
CMD ["node", "src/server.js"]
