import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";

/** A screen the login browser draws on, which the phone sees through noVNC. */
export interface Display {
  /** X display for the browser, such as ":99". Null in tests, which run headless. */
  readonly name: string | null;
  stop(): Promise<void>;
}

export type DisplayStarter = () => Promise<Display>;

export interface VirtualDisplayOptions {
  /** Such as ":99". */
  display: string;
  width: number;
  height: number;
  /** Where websockify serves noVNC and the screen's websocket, such as 0.0.0.0:6080. */
  listen: string;
  /** noVNC's files, from the novnc package. */
  webRoot?: string;
}

/**
 * Phone-shaped, so the portal shows its mobile layout. 500 wide because Linux
 * Chromium won't make a window narrower: on a 412-wide screen the right 88 px
 * were cut off. (Forcing a device scale factor doesn't help: the minimum
 * counts in scaled pixels too.) noVNC scales it to fit the phone, so the
 * height matters as much: at 1110 the height set the scale on a phone, about
 * 60%, and captcha squares came out tiny. 800 still fits everything a login
 * shows: the form (it ends about 430 px down), the cookie banner (about 560
 * tall) and a picture puzzle (about 580). On a typical phone the width then
 * sets the scale, about 78%.
 */
export const PHONE_SCREEN = { width: 500, height: 800 } as const;

const START_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 3_000;
/** Only websockify's port is reachable from outside the container; the VNC server isn't. */
const VNC_PORT = 5900;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(what: string, ready: () => Promise<boolean>, children: ChildProcess[]): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const dead = children.find((child) => child.exitCode !== null || child.signalCode !== null);
    if (dead) throw new Error(`${what}: ${dead.spawnfile} exited (${dead.exitCode ?? dead.signalCode})`);
    if (await ready()) return;
    await sleep(100);
  }
  throw new Error(`${what} didn't start within ${START_TIMEOUT_MS / 1000} s`);
}

function accepts(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    socket.once("connect", () => socket.end(() => resolve(true)));
    socket.once("error", () => resolve(false));
  });
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false,
  );
}

async function terminate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), STOP_TIMEOUT_MS);
  await exited;
  clearTimeout(timer);
}

/**
 * Xvfb for the browser, x11vnc on it (localhost only, no password: websockify
 * is its only client), and websockify, which serves noVNC and bridges its
 * websocket to VNC. Caddy reaches websockify after its ticket check (M6.2.4).
 * Started for one login and stopped after it, so nothing listens in between.
 */
export function virtualDisplay(options: VirtualDisplayOptions): DisplayStarter {
  return async () => {
    const number = options.display.replace(/^:/, "");
    // Left behind by a container that was killed mid-login; only this worker runs Xvfb here.
    await fs.rm(`/tmp/.X${number}-lock`, { force: true });
    await fs.rm(`/tmp/.X11-unix/X${number}`, { force: true });

    const children: ChildProcess[] = [];
    const run = (command: string, args: string[]) => {
      const child = spawn(command, args, { stdio: "ignore" });
      // A missing binary is reported through waitFor, as an exit.
      child.on("error", () => undefined);
      children.push(child);
      return child;
    };
    const stop = async () => {
      for (const child of [...children].reverse()) await terminate(child);
    };

    try {
      run("Xvfb", [options.display, "-screen", "0", `${options.width}x${options.height}x24`, "-nolisten", "tcp"]);
      await waitFor("Xvfb", () => exists(`/tmp/.X11-unix/X${number}`), children);
      run("x11vnc", ["-display", options.display, "-localhost", "-rfbport", String(VNC_PORT), "-nopw", "-forever", "-shared", "-quiet"]);
      await waitFor("x11vnc", () => accepts("127.0.0.1", VNC_PORT), children);
      run("websockify", ["--web", options.webRoot ?? "/usr/share/novnc", options.listen, `127.0.0.1:${VNC_PORT}`]);
      const [host, port] = splitListen(options.listen);
      await waitFor("websockify", () => accepts(host === "0.0.0.0" ? "127.0.0.1" : host, port), children);
    } catch (error) {
      await stop();
      throw error;
    }
    return { name: options.display, stop };
  };
}

export function splitListen(listen: string): [string, number] {
  const separator = listen.lastIndexOf(":");
  const port = Number(listen.slice(separator + 1));
  if (separator <= 0 || !Number.isInteger(port)) throw new Error(`Not host:port: ${listen}`);
  return [listen.slice(0, separator), port];
}
