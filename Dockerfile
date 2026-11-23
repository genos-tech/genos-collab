# node:22-slim, pinned by digest (MIP-2269): a re-tagged image cannot change
# what we build on. Dependabot (docker) moves the digest when the tag is rebuilt.
FROM node:22-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee
WORKDIR /app
# `npm ci` installs exactly what package-lock.json says (MIP-727). The
# `npm install` this replaces re-resolved every range on each build, so
# the image could ship versions no one had tested. Same command Railway
# runs (railway.toml).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY server.js logger.js logRedaction.js bodyReplace.js codeBlockLanguage.js threadsRead.js threadsWrite.js threadsCreate.js blockEdit.js access.js tokenVerify.js viewerComments.js serverOnlyMetadata.js transport.js documentForget.js floodLimits.js orphanSweep.js sweep-orphans.js cron-sweep-orphans.js ./
EXPOSE 8891
CMD ["node", "server.js"]
