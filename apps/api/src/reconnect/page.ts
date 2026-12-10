/**
 * The phone login page. Plain HTML with its script and styles served beside
 * it, so the Content-Security-Policy can refuse anything inline.
 */

/**
 * Same origin only: the page's own script and styles, its API calls, and the
 * screen (noVNC's modules and its websocket, under /vnc/). data: images are
 * noVNC's cursor.
 */
export const PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const MESSAGES = {
  used: ["This link was already used", "Each link works once. Send /login to the bot for a new one."],
  expired: ["This link has expired", "Links work for 15 minutes. Send /login to the bot for a new one."],
  "all-good": ["All good", "The portal session works, so there's nothing to do. You can close this page."],
} as const;

export type MessageKind = keyof typeof MESSAGES;

function layout(body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Log in to zdrofit</title>
<link rel="stylesheet" href="/static/reconnect.css">
</head>
<body>
${body}
</body>
</html>
`;
}

export function messagePage(kind: MessageKind): string {
  const [title, text] = MESSAGES[kind];
  return layout(`<main><h1>${title}</h1><p>${text}</p></main>`);
}

/** "start" shows the button; "resume" is the same phone coming back with its ticket. */
export function loginPage(mode: "start" | "resume"): string {
  return layout(`<main data-mode="${mode}">
<h1>Log in to zdrofit again</h1>
<p id="status">Your email and password will be filled in for you. You tick the box and solve any picture puzzle.</p>
<p id="countdown" hidden></p>
<button id="start" type="button"${mode === "resume" ? " hidden" : ""}>Start</button>
<div id="screen" hidden></div>
</main>
<script src="/static/reconnect.js" defer></script>`);
}

export const PAGE_CSS = `:root { color-scheme: light dark; --fg: #1d1d1f; --bg: #fff; --muted: #6e6e73; --accent: #0a7d3b; }
@media (prefers-color-scheme: dark) { :root { --fg: #f5f5f7; --bg: #111; --muted: #a1a1a6; --accent: #34c768; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 17px/1.45 system-ui, -apple-system, sans-serif; }
main { max-width: 32rem; margin: 0 auto; padding: 24px 16px; }
h1 { font-size: 1.4rem; margin: 0 0 12px; }
p { margin: 0 0 12px; }
#countdown { color: var(--muted); font-variant-numeric: tabular-nums; }
button { width: 100%; padding: 14px; border: 0; border-radius: 12px; background: var(--accent); color: #fff; font: inherit; font-weight: 600; }
button:disabled { opacity: 0.5; }
#screen { margin-top: 12px; width: 100%; height: calc(100dvh - 150px); min-height: 320px; background: #000; border-radius: 8px; overflow: hidden; }
/* While the screen shows, it gets the whole width and every pixel of height the
   two lines of text leave, so captcha squares come out as big as they can. */
main.on-screen { display: flex; flex-direction: column; height: 100dvh; max-width: none; padding: 8px 0 0; }
main.on-screen h1 { display: none; }
main.on-screen p { margin: 0 12px 4px; font-size: 15px; }
main.on-screen #screen { flex: 1 1 auto; height: auto; min-height: 0; margin-top: 4px; border-radius: 0; }
`;

export const PAGE_SCRIPT = `"use strict";
const main = document.querySelector("main");
const statusText = document.getElementById("status");
const countdown = document.getElementById("countdown");
const button = document.getElementById("start");
const TEXT = {
  pending: "Opening the login page…",
  ready: "Tick the box, solve any picture puzzle, then log in.",
  connected: "Connected. Your classes will be booked as planned. You can close this page.",
  failed: "Something went wrong. Send /login to the bot to try again.",
  timeout: "Time ran out. Send /login to the bot for a new link.",
  "no-ticket": "This page has lost its link. Send /login to the bot for a new one.",
  used: "This link was already used. Send /login to the bot for a new one.",
  expired: "This link has expired. Send /login to the bot for a new one.",
  "all-good": "The portal session works, so there's nothing to do. You can close this page.",
};
const view = document.getElementById("screen");
const FINISHED = new Set(["connected", "failed", "timeout", "no-ticket"]);
let deadline = 0;
let rfb = null;

// To noVNC, a long press and a two- or three-finger tap are right and middle
// clicks, which open the browser's menu or paste. The login page needs only
// left clicks, so they're stopped before noVNC sees them, as are a mouse's
// other buttons.
const NOT_LEFT_CLICK = new Set(["longpress", "twotap", "threetap"]);
for (const type of ["gesturestart", "gesturemove", "gestureend"]) {
  view.addEventListener(type, (event) => {
    if (NOT_LEFT_CLICK.has(event.detail && event.detail.type)) event.stopImmediatePropagation();
  }, true);
}
for (const type of ["mousedown", "mouseup"]) {
  view.addEventListener(type, (event) => {
    if (event.button !== 0) event.stopImmediatePropagation();
  }, true);
}

/**
 * noVNC moves a tap within 1 s and 50 px of the previous one onto the
 * previous one's spot, taking it for a double tap. Captcha squares on a phone
 * are closer than that, so tapping the next square hit the last one again.
 * Every tap lands where the finger is. (noVNC 1.3, from the image's novnc
 * package; if the method is renamed this does nothing.)
 */
function tapWhereTouched(RFB) {
  const handleTap = RFB.prototype._handleTapEvent;
  if (typeof handleTap !== "function" || handleTap.whereTouched) return;
  RFB.prototype._handleTapEvent = function (event, buttons) {
    this._gestureLastTapTime = null;
    return handleTap.call(this, event, buttons);
  };
  RFB.prototype._handleTapEvent.whereTouched = true;
}

/**
 * noVNC, from the session worker through Caddy, which lets it through only
 * while the browser is ready. Reopened on the next poll if it drops.
 */
async function openScreen() {
  if (rfb) return;
  rfb = "opening";
  try {
    const { default: RFB } = await import("/vnc/core/rfb.js");
    tapWhereTouched(RFB);
    view.hidden = false;
    main.classList.add("on-screen");
    const connection = new RFB(view, "wss://" + location.host + "/vnc/websockify");
    connection.scaleViewport = true;
    connection.addEventListener("disconnect", () => {
      if (rfb === connection) rfb = null;
    });
    rfb = connection;
  } catch {
    rfb = null;
  }
}

function closeScreen() {
  if (rfb && rfb !== "opening") rfb.disconnect();
  rfb = null;
  view.hidden = true;
  main.classList.remove("on-screen");
}

function show(status) {
  statusText.textContent = TEXT[status] || TEXT.failed;
}

function tick() {
  const left = Math.max(0, Math.round((deadline - Date.now()) / 1000));
  countdown.textContent = left + " s left";
  if (left > 0 && !countdown.hidden) setTimeout(tick, 1000);
}

async function poll() {
  let body;
  try {
    const response = await fetch("/api/reconnect/status", { cache: "no-store" });
    body = await response.json();
  } catch {
    setTimeout(poll, 3000);
    return;
  }
  show(body.status);
  if (FINISHED.has(body.status)) {
    countdown.hidden = true;
    closeScreen();
    return;
  }
  if (body.status === "ready") openScreen();
  if (countdown.hidden) {
    deadline = Date.now() + body.secondsLeft * 1000;
    countdown.hidden = false;
    tick();
  }
  setTimeout(poll, 2000);
}

async function start() {
  button.disabled = true;
  const token = location.pathname.split("/").pop();
  try {
    const response = await fetch("/api/reconnect/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const body = await response.json();
    button.hidden = true;
    show(body.status);
    if (body.status === "started") {
      show("pending");
      poll();
    }
  } catch {
    button.disabled = false;
    statusText.textContent = "Couldn't reach the server. Check your connection and try again.";
  }
}

button.addEventListener("click", start);
if (main.dataset.mode === "resume") poll();
`;
