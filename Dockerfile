FROM node:22-slim
WORKDIR /app
# `npm ci` installs exactly what package-lock.json says (MIP-727). The
# `npm install` this replaces re-resolved every range on each build, so
# the image could ship versions no one had tested. Same command Railway
# runs (railway.toml).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js logger.js logRedaction.js bodyReplace.js codeBlockLanguage.js threadsRead.js threadsWrite.js threadsCreate.js blockEdit.js access.js viewerComments.js serverOnlyMetadata.js transport.js documentForget.js floodLimits.js orphanSweep.js sweep-orphans.js cron-sweep-orphans.js ./
EXPOSE 8891
CMD ["node", "server.js"]
