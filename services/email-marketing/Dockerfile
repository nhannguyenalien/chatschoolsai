FROM node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY management.js api.js db.js worker.js mail.js server.js provision.js schema.sql ./
USER node
EXPOSE 3000
CMD ["node","server.js"]
