# ZdrofiBot

Registers for zdrofit.pl classes the moment registration opens.

It runs as a small service on one VM: a fire worker sends the bookings, a session worker keeps the portal session alive and talks to you on Telegram, and an API serves the phone login page. The first version, a single `index.mjs` script, is in git history.

## Development

Needs Node 24. Run `corepack enable` once, so that `pnpm` is available.

```sh
pnpm install
pnpm test
pnpm typecheck
pnpm lint
pnpm build
```

After changing `libs/db/src/schema.ts`, create a migration with `pnpm db:generate --name <what_changed>`. Without `--name`, drizzle-kit picks random words.

## Running it locally

Postgres runs in Docker locally. In production it's a container on the VM; see [The VM](#the-vm).

```sh
cp .env.example .env              # then set SECRETS_LOCAL_KEK, and TELEGRAM_BOT_TOKEN if you have one
pnpm dev:db                       # Postgres on 127.0.0.1:54320. Stop it with pnpm dev:db:stop
pnpm build
pnpm db:migrate
pnpm cli add-user --name <name> --login <portal email> --club warszawa-zoliborz-szamocka
pnpm cli set-password             # asked twice, not shown; stored encrypted
pnpm cli login                    # a browser opens with the form filled in: tick the checkbox and log in
```

`login` stores the session straight into the encrypted vault. It refuses while the current session still works, so a new login doesn't cut its lifetime measurement short; `--force` overrides that. The browser profile lives in `~/.zdrofibot/profiles`, keeps Google's cookies (which may mean fewer captcha challenges) but never the portal's, and has the password manager turned off. `import-session` with `recon/login.mjs` still works as a fallback.

Then start both workers, each in its own terminal, under `caffeinate -i` so the Mac doesn't sleep:

```sh
caffeinate -i pnpm start:session
caffeinate -i pnpm start:fire
```

Pick classes and add jobs. Only use classes you're happy to book, and never one the MVP is also handling:

```sh
pnpm cli discover
pnpm cli classes --search joga --days 3
pnpm cli add-job --class <id>
pnpm cli jobs
pnpm cli status                   # session state, recorded session lifetimes, recent logins
```

To get alerts on Telegram, set `TELEGRAM_BOT_TOKEN`, restart the session-worker, run `pnpm cli telegram-link` and open the link on your phone. `pnpm cli help` lists every command.

### Settings

Both workers and the CLI read `.env` from the repository root.

| Variable | Meaning |
| --- | --- |
| `DATABASE_URL` | Postgres connection string. On Neon, use the direct endpoint: pg-boss can't use the pooler |
| `SECRETS_LOCAL_KEK` | Development master key, 32 bytes in base64. Ignored when `KMS_KEY_NAME` is set, and refused when `NODE_ENV=production` |
| `KMS_KEY_NAME` | Production: the Cloud KMS key that wraps every secret's data key, as `projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>`. `pnpm cli secrets-check` confirms it works |
| `TELEGRAM_BOT_TOKEN` | From @BotFather. Without it, alerts are only logged. Never commit it or paste it anywhere |
| `WORKER_ID` | Fire worker only. Stable per container, so a restart takes back its own jobs at once. Also names its heartbeat row. Defaults to `fire-<hostname>` |
| `SESSION_WORKER_ID` | Names the session worker's heartbeat row. Defaults to `session-<hostname>` |
| `ZDROFIT_BASE_URL` | Portal origin, for pointing at the mock portal. Defaults to `https://zdrofit.pl` |
| `DISCOVERY_CLUBS` | Extra clubs to keep in the class list, comma-separated |
| `PUBLIC_URL` | Where phones reach the login page, such as `https://34-118-1-2.sslip.io`. With it, alerts and the bot's `/login` carry a one-time Reconnect link, valid 15 minutes. Without it, they say to run `pnpm cli login` |
| `BROWSER_PROFILES_DIR` | Where login browser profiles live. Defaults to `~/.zdrofibot/profiles` |
| `LOGIN_DISPLAY` | An X display, such as `:99`, turns on phone logins: the worker starts a virtual screen there for each one. The image sets it; on the Mac it's unset, so phone logins are off |
| `VNC_LISTEN` | Where websockify serves the phone login screen. Defaults to `127.0.0.1:6080`; compose sets `vnc-screen:6080` |
| `PORTAL_USER_AGENT` | Optional |

Generate a key with `node -e "console.log(crypto.randomBytes(32).toString('base64'))"`. If you lose it, stored sessions can't be read, and you log in again. Secrets sealed with the local key can't be opened with KMS, or the other way round, so a database moves between the two only by logging in again.

## The session worker

Runs periodic work through pg-boss, in Warsaw time:

| Task | When | What |
| --- | --- | --- |
| discovery | hourly, and at start | Copies the public schedule into `portal_activities`, and moves pending jobs if a class's time changes |
| keep-alive | every 20 min, and at start | Checks each live session, keeps rotated cookies, and records a death in `session_ends` with its lifetime. Skips accounts with an armed job |
| alert-ladder | every minute | For each account's next job within the hour, alerts at T-60/30/15/10/5 while the session is dead, then sends one "all good" |
| retention | 03:30 | Drops expired Telegram link codes and reconnect links, login requests a week old, classes over 30 days old that no job uses, and heartbeat rows of workers silent for a week |

It also long-polls Telegram for the bot's commands: the Start link, and `/login`, which checks the session and answers with a Reconnect link only if it isn't working. It writes a heartbeat every 30 s. The fire worker never changes session state, so the session worker is the only writer.

## The fire worker

It writes a heartbeat every 15 s, except in the seconds around a send. On SIGTERM it hands back jobs more than 2 minutes away and finishes the rest, so a stop can take up to about 2.5 minutes.

### How a job fires

1. Every 30 s, jobs opening within 10 minutes are claimed with `FOR UPDATE SKIP LOCKED` and a 45 s lease.
2. At T-60 s the worker loads the session and takes the booking token from another open class. Tokens are per session, so it works for the target. It retries every 10 s until T-3 s, reloading the session each time, so a reconnect just before T still counts.
3. At T-5 s it opens a fresh connection. At T-2 s it writes `FIRING`, its last database write before the response.
4. At T it sends one POST. Several users wanting the same moment go in a new random order each time.
5. "Not open yet" is retried, up to 3 POSTs in total. No answer, or one it can't read, goes to `VERIFYING`. It then reads the class page from the same session. If the class is open with seats left and not booked, it may send one more POST, which is safe because the portal treats a repeat as a no-op.
6. A job whose worker died mid-fire is only checked, never sent again. A job found more than 2 minutes after T becomes `MISSED`.

## Docker images

`deploy/Dockerfile` builds all three apps from one build stage. Run it from the repository root. `.dockerignore` is an allowlist, so `.env`, `.state/` and `recon/.out` never reach the build.

```sh
docker build -f deploy/Dockerfile --target fire-worker -t zdrofibot/fire-worker .
docker build -f deploy/Dockerfile --target api -t zdrofibot/api .
docker build -f deploy/Dockerfile --target session-worker -t zdrofibot/session-worker .
```

Each image holds one app's `dist` and its production dependencies only (`pnpm deploy`). The code is owned by root, and the app runs as `node` or `pwuser`.

The session worker is built on Playwright's image, with Xvfb, x11vnc and noVNC for logins from a phone:
- **The Chromium sandbox stays on.** Docker's default seccomp profile blocks the user namespaces it needs, so the container needs `--security-opt seccomp=deploy/seccomp-chromium.json`. That file is Playwright's profile ([`utils/docker/seccomp_profile.json`](https://github.com/microsoft/playwright/blob/v1.63.0/utils/docker/seccomp_profile.json) at v1.63.0): Docker's default plus `clone`, `setns` and `unshare`.
- **A managed policy** (`deploy/chromium-policy.json`) blocks `file://`, `chrome://`, `devtools://` and `javascript:` URLs. It also turns off the password manager, downloads and extensions.
  - DevTools are kept out by blocking `devtools://`, so F12 opens nothing. `DeveloperToolsAvailability: 2` is not an option: it also cuts Playwright off from the browser, and the login hangs.
  - Playwright's Chromium is Chrome for Testing, so the policy goes in `/etc/opt/chrome_for_testing/policies/managed/`.
  - Headless Chromium ignores the policy, so logins run headed on Xvfb.

To prove both in a built image:

```sh
docker run --rm --init --security-opt seccomp=deploy/seccomp-chromium.json zdrofibot/session-worker \
  xvfb-run -a node dist/cli.js browser-check
```

It passes only when the renderers run inside the sandbox and Chromium refuses every probed page with `ERR_BLOCKED_BY_ADMINISTRATOR`.

## Production stack

`deploy/compose.yaml` runs everything on one machine. The values come from an env file, which on the VM lives on tmpfs and is filled from Secret Manager at boot. The comment at the top of the file lists them. Each service gets only the variables it needs.

```sh
docker compose -f deploy/compose.yaml --env-file /run/zdrofibot/env up -d --build
```

| Service | Role |
| --- | --- |
| `postgres` | Data, on the `pgdata` volume. Not published. On first start, `deploy/postgres-init` creates the database roles below |
| `migrate` | Runs `cli migrate` as `zb_migrator` and exits. The apps start only after it succeeds, so every deploy migrates first |
| `fire-worker` | `WORKER_ID=fire-vm`. Read-only filesystem. Gets 3 minutes to finish jobs when stopped |
| `session-worker` | Chromium's sandbox: Playwright's seccomp profile plus `SYS_CHROOT`, its only capability. Profiles on the `profiles` volume. The phone login screen listens only on the `vnc` network, as `vnc-screen` |
| `api` | Connects as `zb_api`. Read-only filesystem, and only on internal networks: no internet, and no cloud metadata server |
| `caddy` | The only published port, 443. Let's Encrypt through TLS-ALPN; `CADDY_TLS=internal` uses Caddy's own CA instead. `/vnc/` goes to the login screen after the API's ticket check; everything else to the API |

Every container runs with `no-new-privileges`. The apps drop all Linux capabilities, logs rotate, and memory is capped to fit an e2-medium.

### Phone logins

A Reconnect link opens `/r/<token>`. Start uses the link up and opens a login request. Within 2 s the session worker starts a virtual screen (Xvfb, 500×800), opens the login browser on it in kiosk mode with the email and password filled in, and marks the request ready. The page then shows the screen through noVNC, scaled to the phone. You tick the box, solve any picture puzzle and log in; the session goes into the vault and the page says Connected.

Caddy lets `/vnc/` through only for the ticket cookie Start set, and only while its browser is ready. The screen exists only during a login: the worker stops it when the login ends, at the request's 5-minute expiry at the latest, or when the container stops, before the request is closed. A second tap on another link joins the login already open.

### Database roles

Each service connects as its own role, and nothing logs in as a superuser over the network.

| Role | Used by | Can |
| --- | --- | --- |
| `postgres` | You, for maintenance | Everything, but only through `docker compose exec postgres psql -U postgres zdrofibot` |
| `zb_migrator` | `migrate` | Owns the database and every table |
| `zb_worker` | Both workers and the admin CLI | Read and write rows in every table, but not create, change or drop tables. Owns the `pgboss` schema, where the job queue adds its own tables |
| `zb_api` | `api` | Exactly `API_GRANTS` in `libs/db/src/roles.ts`. `secret_blobs` is never on it |
| `zb_readonly` | Backups, and you when looking around | Read everything. It has no password, so it too logs in only through `docker compose exec` |

`cli migrate` resets `zb_worker` and `zb_api` after every migration: the worker to every table, the API to exactly its allowlist, so a new table stays out of the API's reach until it's listed. Anything granted by hand is taken back. Each password is random hex (`openssl rand -hex 32`) and is its own secret. To change one, run `ALTER ROLE ... PASSWORD` as `postgres` and update the secret.

Development keeps one superuser (`compose.dev.yaml`), where none of these roles exist and `migrate` changes no permissions.

### Running it on the Mac

`deploy/compose.local.yaml` runs the same stack locally, to check it before the VM. Its project and volumes are separate, so it never touches the development database. It uses the local key from `.env` instead of KMS and Caddy's own certificate, and it listens only on `127.0.0.1:8443`.

```sh
deploy/local-env.sh   # once: random role passwords in deploy/.env.local
docker compose -f deploy/compose.yaml -f deploy/compose.local.yaml \
  --env-file .env --env-file deploy/.env.local up -d --build
curl -k https://localhost:8443/healthz
```

Its links point to `https://localhost:8443`, so a phone login opens in this Mac's browser, not on the phone. It uses the Telegram bot from `.env`, so stop the workers you started with `pnpm` first. Two workers polling one bot take each other's messages. Run CLI commands inside the container with `docker compose ... exec session-worker node dist/cli.js <command>`. To remove it with its data, use `down -v`.

### Google Cloud

`deploy/gcp-setup.sh <project> <alert-email>` sets up everything the VM needs, once, from the Mac. Use a project of its own with billing enabled. It's safe to run again: what exists is kept.

| What | Details |
| --- | --- |
| VM `zdrofibot` | e2-medium in europe-central2-a, Ubuntu 24.04, 30 GB disk, Shielded VM, deletion protection. About $35 a month on demand |
| Network | Its own VPC: 443 open to everyone, SSH only through IAP (`gcloud compute ssh ... --tunnel-through-iap`), with OS Login |
| Address | A static IP. The site is `https://<ip-with-dashes>.sslip.io`, stored as the VM's `site-host` metadata |
| KMS | Key ring `zdrofibot`, key `secrets`, stored as `kms-key-name` metadata. Key rings can't be deleted |
| Secret Manager | The four database passwords, generated, and `telegram-bot-token`, typed at a hidden prompt. Use a new bot for production, not the development one |
| Backups | `gs://<project>-zdrofibot-backups`, objects deleted after 30 days. The VM can add dumps but not read or delete them |
| Service account `zdrofibot-vm` | Encrypt and decrypt with that one key, read those secrets, add backups, write logs and metrics |
| Uptime check | `/healthz` every minute from several regions, emailing you after 5 minutes down. Added on the run after the first deploy, since it needs a live site |

### The VM

`deploy/vm-bootstrap.sh <project>` sets up the VM once `gcp-setup.sh` has made it. It copies `deploy/vm/` over IAP SSH and runs its `install.sh` as root. Run it again after changing anything in `deploy/vm/`.

| What | Details |
| --- | --- |
| Docker Engine | From Docker's apt repository, with `live-restore`, so containers keep running while Docker restarts. Installed once and never upgraded by the script, because an upgrade restarts Docker. Upgrade by hand, away from any job |
| Ops Agent | Memory, CPU and disk use, and system logs, in Cloud Monitoring and Logging. Memory use decides whether e2-medium is enough |
| Clock | Checks that chrony is synced to Google's metadata server, which Ubuntu's image already sets up |
| `zdrofibot.service` | At boot, `zdrofibot-env` writes `/run/zdrofibot/env` from Secret Manager and the VM's metadata, then compose starts the stack from `/opt/zdrofibot/app`. At shutdown it stops the stack before Docker stops, giving the fire worker its 3 minutes. Don't restart it to deploy, because that stops everything |
| `zdrofibot-backup.timer` | At 03:30 Warsaw time, `pg_dump` as `zb_readonly` into the backup bucket. A missed run happens at the next boot |
| `zdrofibot-compose` | `docker compose` with the production files, such as `zdrofibot-compose ps` or `zdrofibot-compose logs -f --since 10m fire-worker`. It runs itself with sudo |
| `zb` | The admin CLI inside the session-worker container, such as `zb status` or `zb set-password --user <id>`. `zb users` lists the ids |

The VM reads secrets as its service account through the metadata server, so nothing on it holds a key. After changing a secret, run `sudo zdrofibot-env`, then recreate the services that use it with `zdrofibot-compose up -d --force-recreate <service>`. Changing a database password also needs `ALTER ROLE` (see `deploy/postgres-init/10-roles.sh`).

Built images are never pulled (`pull_policy: never`). A registry's `zdrofibot/*` image could belong to anyone.

To restore a dump, do it from the Mac, because the VM can't read the bucket:

```sh
gcloud storage ls gs://<project>-zdrofibot-backups/
gcloud storage cp gs://<project>-zdrofibot-backups/<name>.dump .
docker run -d --name zb-restore -e POSTGRES_PASSWORD=scratch postgres:18-alpine
docker exec zb-restore createdb -U postgres scratch      # once Postgres is up
docker exec -i zb-restore pg_restore -U postgres --no-owner --no-privileges -d scratch < <name>.dump
```

### Deploying

```sh
deploy/deploy.sh "$(gcloud config get project)" <ref>      # such as HEAD or a tag
```

It sends `git archive <ref>` over IAP SSH, so only committed files go and the VM needs no git. First, `deploy/check-commit.sh` refuses a commit that holds secret-looking files or contents: `.env` files other than `.env.example`, keys and certificates, cloud credentials, `.state/`, `recon/.out/`, session or profile dumps, private keys, Google service account keys and Telegram bot tokens. If it fires, the secret is in git history too, so rotate it. On the VM, `deploy/vm/release.sh` from that same commit:

1. Unpacks it into `/opt/zdrofibot/app.new` and refreshes `/run/zdrofibot/env`.
2. Refuses if a job fires within 30 minutes or is being sent or checked (`zb jobs --due-within 30m`, exit code 3), because building takes minutes of CPU.
3. Builds the images beside the running stack. If the build fails, nothing running changes.
4. Checks again for jobs within 10 minutes, then moves the release to `/opt/zdrofibot/app`. The previous release is kept in `app.prev`.
5. Runs `up -d`, which migrates first, then recreates only what changed. On the first deploy it starts `zdrofibot.service`.
6. Waits up to 5 minutes until both workers have written a heartbeat since the deploy began and `/healthz` answers through Caddy. On the first deploy that includes getting the certificate. Then it checks that nothing restarts for 30 s.

The Mac then checks `/healthz` from outside. Only one deploy runs at a time. `--force` as a third argument skips the job check: use it only when a stuck job blocks every deploy.

To roll back, deploy an older commit. Migrations only go forward, so an older commit works only if it has the same migrations.

## Layout

| Path | Purpose |
| --- | --- |
| `apps/api` | HTTP API. `GET /healthz` is 200 only while both workers have written a heartbeat in the last 2 minutes, and 503 otherwise. `/r/<token>` is the phone login page: opening it changes nothing, and Start uses the link up, opens a login request for the session worker, and sets a 5-minute ticket cookie. `/api/reconnect/auth` is Caddy's check before the login screen: 204 only for a live ticket whose browser is ready |
| `apps/fire-worker` | Fires registrations. Must never depend on Playwright |
| `apps/session-worker` | Discovery, keep-alive, alerts, Telegram, assisted and phone logins, and the admin CLI. The only app with a browser |
| `libs/portal` | The only code that knows the portal's URLs and markup |
| `libs/scheduling` | Opening times and job states |
| `libs/db` | Schema and migrations. `@zdrofibot/db/testing` gives tests an in-memory Postgres |
| `libs/crypto` | Envelope encryption for secrets |
| `libs/sessions` | Reads and writes encrypted portal sessions |
| `deploy` | Dockerfile, compose, Caddy, Chromium policy and seccomp profile, and the Google Cloud scripts. `deploy/vm/` is what `vm-bootstrap.sh` installs on the VM |
| `test/mock-portal` | Fake portal for tests, rendering real markup from `fixtures/` |
| `recon/` | Throwaway probes. See `recon/README.md` |

Regenerate fixtures with `node recon/make-fixtures.mjs`. It fails if anything personal or a real token gets through.
