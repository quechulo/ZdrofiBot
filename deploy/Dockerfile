# syntax=docker/dockerfile:1
# One build, three images. From the repository root:
#   docker build -f deploy/Dockerfile --target fire-worker -t zdrofibot/fire-worker .
# Targets: fire-worker, api, session-worker.

ARG NODE_IMAGE=node:24-slim
# Must match the playwright version in pnpm-lock.yaml, so the browsers fit.
ARG PLAYWRIGHT_IMAGE=mcr.microsoft.com/playwright:v1.63.0-noble

FROM ${NODE_IMAGE} AS build
RUN npm install --global pnpm@12.18.0
WORKDIR /src
# Dependencies first, so a code change doesn't download them again.
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
RUN pnpm install --offline --frozen-lockfile && pnpm build
# Each app with only its production dependencies, and only the files listed in
# its package.json (dist, plus the db migrations).
RUN pnpm --filter @zdrofibot/fire-worker deploy --prod /out/fire-worker \
 && pnpm --filter @zdrofibot/api deploy --prod /out/api \
 && pnpm --filter @zdrofibot/session-worker deploy --prod /out/session-worker

# The code is owned by root and the process runs as another user, so it can't
# change its own code.

FROM ${NODE_IMAGE} AS fire-worker
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out/fire-worker ./
USER node
CMD ["node", "dist/main.js"]

FROM ${NODE_IMAGE} AS api
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY --from=build /out/api ./
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]

# Headed Chromium on a virtual display, shown to the phone through noVNC (M6.2).
FROM ${PLAYWRIGHT_IMAGE} AS session-worker
RUN apt-get update \
 && apt-get install --yes --no-install-recommends xvfb x11vnc novnc websockify \
 && rm -rf /var/lib/apt/lists/*
# Playwright's Chromium is Chrome for Testing, which reads managed policies from
# here (not /etc/chromium). The password manager, downloads and extensions are
# off, and file://, chrome://, devtools:// and javascript: URLs are blocked.
#
# DevTools are kept out by blocking devtools:// (F12 and Ctrl+Shift+I/J then
# open nothing), not by DeveloperToolsAvailability=2: that also cuts Playwright
# off from its own browser, so the launch hangs. The policy sets 1 to say so.
#
# Headless Chromium ignores this policy; logins run headed on Xvfb, and
# `xvfb-run -a node dist/cli.js browser-check` proves the policy holds there.
COPY deploy/chromium-policy.json /etc/opt/chrome_for_testing/policies/managed/zdrofibot.json
# LOGIN_DISPLAY turns phone logins on: Xvfb, x11vnc and websockify start for
# each one. VNC_LISTEN (compose) says where Caddy reaches the screen.
ENV NODE_ENV=production BROWSER_PROFILES_DIR=/data/profiles LOGIN_DISPLAY=:99
RUN install --directory --owner=pwuser --group=pwuser --mode=700 /data /data/profiles
WORKDIR /app
COPY --from=build /out/session-worker ./
USER pwuser
CMD ["node", "dist/main.js"]
