FROM node:24.24.0-trixie-slim AS deps

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:24.24.0-trixie-slim

WORKDIR /app

# The app runs with plain node; drop the bundled package-manager tooling.
RUN rm -rf /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/lib/node_modules/npm \
      /usr/local/lib/node_modules/corepack \
      /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v* \
 && for p in npm npx corepack yarn yarnpkg; do \
      if [ -e "/usr/local/bin/$p" ] || [ -L "/usr/local/bin/$p" ]; then \
        echo "failed to remove $p" >&2; exit 1; \
      fi; \
    done \
 && if [ -e /usr/local/lib/node_modules/npm ] || [ -e /usr/local/lib/node_modules/corepack ]; then \
      echo "failed to remove package dirs" >&2; exit 1; \
    fi \
 && for d in /opt/yarn-v*; do \
      if [ -e "$d" ]; then echo "failed to remove $d" >&2; exit 1; fi; \
    done

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY index.js daily-override.js exercises.js user-settings.js security.js http-headers.js token-store.js oauth-token.js pkce.js mcp-http.js ./

ENV NODE_ENV=production

# Token store directory; a fresh named volume mounted here inherits this ownership.
RUN mkdir /data && chown node:node /data

# Run as the unprivileged user from the base image (uid 1000); app files stay root-owned and read-only.
USER node

EXPOSE 10000

CMD ["node", "index.js"]
