# node:24-trixie-slim (Node 24, Debian 13), pinned by digest (MIP-2269): a re-tagged image cannot change
# what we build on. Dependabot (docker) moves the digest when the tag is rebuilt.
FROM node:24-trixie-slim@sha256:83079001d4ca6bf276035aa1c7b819b9542fc87a858a4fdc52ccc014bbf92143
WORKDIR /app
# `npm ci` installs exactly what package-lock.json says (MIP-727). The
# `npm install` this replaces re-resolved every range on each build, so
# the image could ship versions no one had tested. Same command as the
# one stored on the Railway service.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY server.js logger.js logRedaction.js bodyReplace.js codeBlockLanguage.js threadsRead.js threadsWrite.js threadsCreate.js threadsDelete.js blockEdit.js access.js tokenVerify.js viewerComments.js serverOnlyMetadata.js commentAuthors.js transport.js documentForget.js documentStore.js floodLimits.js cloudflare.js securityHeaders.js orphanSweep.js sweep-orphans.js cron-sweep-orphans.js ./
# The process is not root and can only read the code, which stays root's (MIP-3828).
USER node
EXPOSE 8891
# Node's heap size, chosen for the service's 500 MB memory limit. Change the two together.
ENV NODE_OPTIONS=--max-old-space-size=384
CMD ["node", "server.js"]
