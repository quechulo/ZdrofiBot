// Admin commands. Run with:
//   pnpm cli <command> [options]
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { createKeyWrapper, SecretBox } from "@zdrofibot/crypto";
import {
  createDb,
  loginAttempts,
  migrateDatabase,
  portalAccounts,
  portalActivities,
  portalSessions,
  registrationJobs,
  sessionEnds,
  users,
  type AnyDatabase,
} from "@zdrofibot/db";
import { portalCookiesOnly, type StoredState } from "@zdrofibot/portal";
import { PORTAL_TIME_ZONE } from "@zdrofibot/scheduling";
import { and, asc, desc, eq, gt, ilike, inArray, lte, sql } from "drizzle-orm";
import { loadConfig } from "./config.js";
import { findActivity } from "./discovery.js";
import type { Log } from "./log.js";
import { jobsDue, parseWindow } from "./jobs-due.js";
import { checkBrowser } from "./login/browser-check.js";
import { ProfileInUseError } from "./login/browser.js";
import { buildServices } from "./services.js";
import { listUsers } from "./users.js";

const HELP = `Commands:
  migrate                                   apply database migrations
  secrets-check                             seal and open a test value with the configured master key
  browser-check                             prove the login browser is sandboxed and locked down (server image)
  add-user --name <n> --login <email> --club <slug>
  users                                     every user's id, login, Telegram link and session
  set-password [--user <id>]                store the portal password, encrypted, to pre-fill logins
  login [--force] [--user <id>]             log in in a browser window; the session is stored directly
  import-session --recon <name> [--user <id>]   store a session from recon/login.mjs (fallback)
  import-session --state <file> [--logged-in-at <iso>] [--user <id>]
  status [--user <id>]                      sessions, session lifetimes and recent logins
  discover                                  refresh the class list now
  classes [--club <slug>] [--days 3] [--search <text>]
  add-job --class <id> [--user <id>]
  jobs [--user <id>]
  jobs --due-within <10m>                   every user's jobs firing soon or in progress; exit code 3 if any
  cancel-job --job <id or prefix>
  telegram-link [--user <id>]               one-time link to bind your Telegram chat`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: "string" },
    login: { type: "string" },
    club: { type: "string" },
    recon: { type: "string" },
    state: { type: "string" },
    "logged-in-at": { type: "string" },
    user: { type: "string" },
    days: { type: "string" },
    search: { type: "string" },
    class: { type: "string" },
    job: { type: "string" },
    "due-within": { type: "string" },
    force: { type: "boolean" },
  },
});

const log: Log = { log: console.log, warn: console.warn, error: console.error };
const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

const warsaw = new Intl.DateTimeFormat("en-GB", {
  timeZone: PORTAL_TIME_ZONE,
  weekday: "short",
  day: "2-digit",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});
const when = (date: Date | null) => (date ? warsaw.format(date) : "-");

/** pnpm runs scripts from the package folder, so relative paths start where pnpm was run. */
const fromInvocation = (file: string) => path.resolve(process.env.INIT_CWD ?? process.cwd(), file);
const reconOut = new URL("../../../recon/.out/", import.meta.url);

async function resolveUser(db: AnyDatabase): Promise<string> {
  if (values.user) return values.user;
  const all = await db.select({ id: users.id }).from(users).limit(2);
  if (all.length === 1) return all[0]!.id;
  return fail(all.length === 0 ? "No users yet. Run add-user first." : "Several users exist. Pass --user <id> (see: users).");
}

async function accountFor(db: AnyDatabase, userId: string) {
  const [account] = await db.select().from(portalAccounts).where(eq(portalAccounts.userId, userId));
  return account ?? fail(`User ${userId} has no portal account. Run add-user first.`);
}

/** Typed ahead of the current prompt, e.g. both entries pasted at once. Kept for the next one. */
let typedAhead: string[] = [];

/** Reads a line without echoing it. Only from a terminal, so it can't come from a pipe or shell history. */
function readHidden(prompt: string): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY) fail("set-password needs an interactive terminal.");
  process.stdout.write(prompt);
  input.setRawMode(true);
  input.setEncoding("utf8");
  return new Promise((resolve) => {
    let value: string[] = [];
    const finish = (rest: string[]) => {
      typedAhead = rest;
      input.off("data", onData);
      input.setRawMode(false);
      input.pause();
      process.stdout.write("\n");
    };
    const consume = (chars: string[]): boolean => {
      for (const [index, char] of chars.entries()) {
        if (char === "\r" || char === "\n") {
          finish(chars.slice(index + 1));
          resolve(value.join(""));
          return true;
        }
        if (char === "\u0003") {
          finish([]);
          process.exit(130);
        }
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else value.push(char);
      }
      return false;
    };
    const onData = (chunk: string) => void consume([...chunk]);
    const pending = typedAhead;
    typedAhead = [];
    if (consume(pending)) return;
    input.on("data", onData);
    input.resume();
  });
}

/**
 * Proves the master key works before any real secret depends on it: on the VM,
 * that the service account may use the KMS key. Needs no database.
 */
async function secretsCheck(settings: Parameters<typeof createKeyWrapper>[0]): Promise<void> {
  let keys: ReturnType<typeof createKeyWrapper>;
  try {
    keys = createKeyWrapper(settings);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const { wrapper, description } = keys;
  const box = new SecretBox(wrapper);
  const probe = crypto.randomBytes(32);
  const started = performance.now();
  try {
    const opened = await box.open(await box.seal(probe, "secrets-check"), "secrets-check");
    if (!opened.equals(probe)) fail(`${description}: the value came back different.`);
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
    fail(`${description}: ${message}`);
  }
  console.log(`${description}: sealed and opened a test value in ${Math.round(performance.now() - started)} ms.`);
}

/** Needs no database or settings, so it runs in a bare container. */
async function browserCheck(): Promise<void> {
  if (process.platform === "linux" && !process.env.DISPLAY) {
    fail("No display. Run it as: xvfb-run -a node dist/cli.js browser-check");
  }
  let result: Awaited<ReturnType<typeof checkBrowser>>;
  try {
    result = await checkBrowser();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/sandbox/i.test(message)) {
      return fail("Chromium's sandbox couldn't start. Run the container with --security-opt seccomp=deploy/seccomp-chromium.json.");
    }
    return fail(`Chromium didn't start: ${message.split("\n")[0]}`);
  }
  console.log(`  sandbox      ${result.sandboxed === null ? "can't tell outside Linux" : result.sandboxed ? "on" : "OFF"}`);
  for (const page of result.pages) console.log(`  ${page.blocked ? "blocked" : "OPEN   "}      ${page.url} (${page.detail})`);
  if (result.sandboxed !== true || result.pages.some((page) => !page.blocked)) {
    fail("The browser isn't locked down. Outside the server image this is expected: the policy isn't installed.");
  }
  console.log("Locked down.");
}

async function main() {
  const [command] = positionals;
  if (!command || command === "help") return console.log(HELP);
  if (command === "browser-check") return browserCheck();
  const config = loadConfig(process.env);
  if (command === "migrate") {
    const { roles } = await migrateDatabase(config.databaseUrl);
    console.log("Migrations applied.");
    return console.log(roles.length ? `Permissions reset for ${roles.join(", ")}.` : "No app roles here, so permissions are left as they are.");
  }
  if (command === "secrets-check") return secretsCheck(config.keys);

  const { db, pool } = createDb(config.databaseUrl);
  const services = buildServices(db, config, log);
  try {
    switch (command) {
      case "add-user": {
        if (!values.name || !values.login || !values.club) fail("add-user needs --name, --login and --club.");
        const [user] = await db.insert(users).values({ displayName: values.name!, role: "admin" }).returning();
        await db.insert(portalAccounts).values({ userId: user!.id, login: values.login!, homeClubSlug: values.club! });
        console.log(`User ${user!.id} created.`);
        break;
      }

      case "set-password": {
        const account = await accountFor(db, await resolveUser(db));
        const first = await readHidden(`Portal password for ${account.login}: `);
        if (!first) fail("Empty password. Nothing was stored.");
        if ((await readHidden("Again: ")) !== first) fail("The two entries differ. Nothing was stored.");
        await services.vault.savePassword(account.id, first);
        console.log("Password stored, encrypted. It's only used to pre-fill the login form.");
        break;
      }

      case "login": {
        const account = await accountFor(db, await resolveUser(db));
        if (!values.force && (await services.keepAlive.checkAccount(account.id)) === "alive") {
          fail("The current session still works, and a new login would cut its lifetime measurement short. Pass --force to log in anyway.");
        }
        if (!(await services.vault.loadPassword(account.id))) console.log("No password stored, so only the email is filled in. Run set-password to change that.");
        console.log("A browser window opens with the form filled in. Tick the checkbox, solve any challenge and log in. You have 5 minutes; Ctrl+C cancels.");
        const controller = new AbortController();
        const onInterrupt = () => controller.abort();
        process.on("SIGINT", onInterrupt);
        try {
          const result = await services.login.run(account.id, { trigger: "cli", signal: controller.signal });
          const seconds = Math.round(result.durationMs / 1000);
          if (result.outcome === "ok") {
            console.log(`Logged in after ${seconds} s, ${result.challengeShown ? "with an image challenge" : "with no image challenge"}. Session stored. Check: ${result.check}.`);
          } else {
            console.log(`Login ${result.outcome} after ${seconds} s. Nothing was stored.`);
            process.exitCode = 1;
          }
        } catch (error) {
          if (error instanceof ProfileInUseError) fail(error.message);
          throw error;
        } finally {
          process.off("SIGINT", onInterrupt);
        }
        break;
      }

      case "import-session": {
        const userId = await resolveUser(db);
        const account = await accountFor(db, userId);
        const statePath = values.recon ? new URL(`state-${values.recon}.json`, reconOut) : fromInvocation(values.state ?? fail("Pass --recon <name> or --state <file>."));
        const raw = JSON.parse(fs.readFileSync(statePath, "utf8")) as StoredState;
        let loggedInAt = values["logged-in-at"] ? new Date(values["logged-in-at"]) : null;
        if (!loggedInAt && values.recon) {
          const meta = new URL(`meta-${values.recon}.json`, reconOut);
          if (fs.existsSync(meta)) loggedInAt = new Date((JSON.parse(fs.readFileSync(meta, "utf8")) as { loggedInAt: string }).loggedInAt);
        }
        if (!loggedInAt || Number.isNaN(loggedInAt.getTime())) fail("Unknown login time. Pass --logged-in-at <iso>.");
        const state = portalCookiesOnly(raw, new URL(config.portalOrigin).hostname) ?? fail("That state file has no portal session cookie.");
        await services.vault.storeLogin(account.id, state, loggedInAt!);
        const outcome = await services.keepAlive.checkAccount(account.id);
        console.log(`Session stored (logged in ${when(loggedInAt)}). Check: ${outcome}.`);
        if (outcome === "ended") process.exitCode = 1;
        break;
      }

      case "users": {
        const rows = await listUsers(db);
        if (rows.length === 0) console.log("No users yet. Run add-user first.");
        for (const row of rows) {
          const account = row.login ? `${row.login} (${row.club})` : "no portal account";
          console.log(`${row.id}  ${row.name}: ${account}, session ${row.session ?? "none"}, Telegram ${row.telegramLinked ? "linked" : "not linked"}`);
        }
        break;
      }

      case "status": {
        // Everyone's unless --user is given.
        const account = values.user ? await accountFor(db, values.user) : null;
        const sessions = await db
          .select({ login: portalAccounts.login, state: portalSessions.state, loggedInAt: portalSessions.loggedInAt, lastOkAt: portalSessions.lastOkAt, failures: portalSessions.failureCount, chat: users.telegramChatId })
          .from(portalAccounts)
          .innerJoin(users, eq(users.id, portalAccounts.userId))
          .leftJoin(portalSessions, eq(portalSessions.portalAccountId, portalAccounts.id))
          .where(account ? eq(portalAccounts.id, account.id) : undefined);
        for (const row of sessions) {
          console.log(`${row.login}: ${row.state ?? "no session"}, logged in ${when(row.loggedInAt)}, last ok ${when(row.lastOkAt)}, failed checks ${row.failures ?? 0}, Telegram ${row.chat ? "linked" : "not linked"}`);
        }
        const ends = await db
          .select()
          .from(sessionEnds)
          .where(account ? eq(sessionEnds.portalAccountId, account.id) : undefined)
          .orderBy(desc(sessionEnds.endedAt))
          .limit(10);
        if (ends.length > 0) console.log("\nSession lifetimes (died between last ok and ended):");
        for (const end of ends) {
          const hours = (date: Date | null) => (date && end.loggedInAt ? ((date.getTime() - end.loggedInAt.getTime()) / 3_600_000).toFixed(1) : "?");
          console.log(`  logged in ${when(end.loggedInAt)}: alive at ${hours(end.lastOkAt)} h, dead by ${hours(end.endedAt)} h (${end.reason})`);
        }
        const attempts = await db
          .select()
          .from(loginAttempts)
          .where(account ? eq(loginAttempts.portalAccountId, account.id) : undefined)
          .orderBy(desc(loginAttempts.startedAt))
          .limit(5);
        if (attempts.length > 0) console.log("\nRecent logins:");
        for (const attempt of attempts) {
          const seconds = Math.round((attempt.finishedAt.getTime() - attempt.startedAt.getTime()) / 1000);
          console.log(`  ${when(attempt.startedAt)}: ${attempt.outcome} after ${seconds} s, ${attempt.challengeShown ? "image challenge" : "no image challenge"} (${attempt.trigger})`);
        }
        break;
      }

      case "discover":
        await services.discovery.run();
        break;

      case "classes": {
        const now = new Date();
        const days = Number(values.days ?? 3);
        const rows = await db
          .select()
          .from(portalActivities)
          .where(
            and(
              gt(portalActivities.startsAt, now),
              lte(portalActivities.startsAt, new Date(now.getTime() + days * 86_400_000)),
              values.club ? eq(portalActivities.clubSlug, values.club) : undefined,
              values.search ? ilike(portalActivities.name, `%${values.search}%`) : undefined,
            ),
          )
          .orderBy(asc(portalActivities.startsAt));
        if (rows.length === 0) console.log("No classes. Run discover, or widen --days.");
        for (const row of rows) {
          const seats = row.seatsTotal === null ? "" : ` ${row.seatsTaken}/${row.seatsTotal}`;
          console.log(`${row.id}  ${when(row.startsAt)}  opens ${when(row.opensAt)}  ${row.window.padEnd(8)}${seats}  ${row.name}`);
        }
        break;
      }

      case "add-job": {
        const userId = await resolveUser(db);
        await accountFor(db, userId);
        const activity = (await findActivity(db, Number(values.class ?? fail("Pass --class <id>.")))) ?? fail("Unknown class. Run discover first.");
        if (activity.opensAt.getTime() <= Date.now()) fail("Registration for this class is already open. Book it on the website.");
        const [job] = await db.insert(registrationJobs).values({ userId, portalActivityId: activity.id, opensAt: activity.opensAt }).returning();
        console.log(`Job ${job!.id} added: ${activity.name}, ${when(activity.startsAt)}. Fires at ${when(activity.opensAt)}.`);
        break;
      }

      case "jobs": {
        if (values["due-within"] !== undefined) {
          const windowMs = parseWindow(values["due-within"]) ?? fail("--due-within takes minutes, such as 10m.");
          const due = await jobsDue(db, new Date(), windowMs);
          if (due.length === 0) {
            console.log(`No job fires within ${values["due-within"]} or is in progress.`);
            break;
          }
          for (const job of due) console.log(`${job.id.slice(0, 8)}  ${job.state.padEnd(9)}  fires ${when(job.opensAt)}  ${job.name}  (${job.login})`);
          // Distinct from 1, which is any other failure.
          process.exitCode = 3;
          break;
        }
        const userId = await resolveUser(db);
        const rows = await db
          .select({ job: registrationJobs, name: portalActivities.name, startsAt: portalActivities.startsAt })
          .from(registrationJobs)
          .innerJoin(portalActivities, eq(portalActivities.id, registrationJobs.portalActivityId))
          .where(eq(registrationJobs.userId, userId))
          .orderBy(desc(registrationJobs.opensAt))
          .limit(20);
        for (const { job, name, startsAt } of rows) {
          const detail = [job.errorCode, job.sendLatencyMs === null ? null : `sent T+${job.sendLatencyMs}ms`, job.postsSent ? `${job.postsSent} POST` : null].filter(Boolean).join(", ");
          console.log(`${job.id.slice(0, 8)}  ${job.state.padEnd(9)}  fires ${when(job.opensAt)}  ${name}, ${when(startsAt)}${detail ? `  (${detail})` : ""}`);
        }
        break;
      }

      case "cancel-job": {
        const prefix = values.job ?? fail("Pass --job <id or prefix>.");
        const matches = await db
          .select({ id: registrationJobs.id })
          .from(registrationJobs)
          .where(and(sql`${registrationJobs.id}::text like ${`${prefix}%`}`, inArray(registrationJobs.state, ["SCHEDULED", "ARMED"])));
        if (matches.length !== 1) fail(matches.length === 0 ? "No pending job matches." : "Several jobs match. Use a longer prefix.");
        // An armed job then fails the fire worker's FIRING check, so nothing is sent.
        await db.update(registrationJobs).set({ state: "CANCELLED", updatedAt: new Date() }).where(eq(registrationJobs.id, matches[0]!.id));
        console.log(`Job ${matches[0]!.id} cancelled.`);
        break;
      }

      case "telegram-link": {
        if (!services.linker) fail("Set TELEGRAM_BOT_TOKEN first.");
        const link = await services.linker!.createLink(await resolveUser(db));
        console.log(`Open this on your phone and press Start. It works once, for 30 minutes:\n${link}`);
        console.log("The session-worker must be running to receive it.");
        break;
      }

      default:
        fail(`Unknown command "${command}".\n\n${HELP}`);
    }
  } finally {
    await pool.end();
  }
}

await main();
