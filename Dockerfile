FROM node:22-slim

WORKDIR /app

COPY package.json ./
RUN npm install --production

COPY server.js logger.js bodyReplace.js access.js viewerComments.js ./

EXPOSE 8891

CMD ["node", "server.js"]
