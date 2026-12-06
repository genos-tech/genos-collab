# node:22-slim, pinned by digest (MIP-2269): a re-tagged image cannot change
# what we build on. Dependabot (docker) moves the digest when the tag is rebuilt.
FROM node:22-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
WORKDIR /app
# `npm ci` installs exactly what package-lock.json says (MIP-727). The
# `npm install` this replaces re-resolved every range on each build, so
# the image could ship versions no one had tested. Same command as the
# one stored on the Railway service.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY server.js logger.js logRedaction.js bodyReplace.js codeBlockLanguage.js threadsRead.js threadsWrite.js threadsCreate.js blockEdit.js access.js tokenVerify.js viewerComments.js serverOnlyMetadata.js transport.js documentForget.js floodLimits.js securityHeaders.js orphanSweep.js sweep-orphans.js cron-sweep-orphans.js ./
EXPOSE 8891
# Node's heap size, chosen for the service's 500 MB memory limit. Change the two together.
ENV NODE_OPTIONS=--max-old-space-size=384
CMD ["node", "server.js"]
