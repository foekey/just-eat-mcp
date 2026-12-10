// Login: opens a separate browser window (its own profile, so it doesn't share or clash with
// your normal browser login), you sign in to Just Eat as usual, and the server reads the
// login from that window by itself, saves it and closes the window. The token is never shown
// to the model. If no Chromium browser (Brave, Chrome, Edge) is installed, it falls back to the
// clipboard method: run a one-line console snippet on just-eat.co.uk.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { refreshAccessToken, TOKEN_FILE } from "./client.js";

const STORAGE_KEY = "oidc.user:https://auth.just-eat.co.uk:consumer_web_je";
export const SNIPPET = `copy(JSON.parse(localStorage['${STORAGE_KEY}']).refresh_token)`;
const LOGIN_URL = "https://www.just-eat.co.uk/account/login";
const TOKEN_RE = /^[A-Za-z0-9_-]{30,200}$/;
const PROFILE_DIR = process.env.JUST_EAT_BROWSER_PROFILE || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".browser-profile");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------- browser window (Chrome DevTools Protocol, no extra packages) ----------------
function findBrowser() {
  if (process.env.JUST_EAT_BROWSER) return process.env.JUST_EAT_BROWSER;
  const W = (p) => [process.env.LOCALAPPDATA, process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"]].filter(Boolean).map((b) => path.join(b, p));
  const c =
    process.platform === "win32"
      ? [...W("BraveSoftware\\Brave-Browser\\Application\\brave.exe"), ...W("Google\\Chrome\\Application\\chrome.exe"), ...W("Microsoft\\Edge\\Application\\msedge.exe")]
      : process.platform === "darwin"
        ? ["/Applications/Brave Browser.app/Contents/MacOS/Brave Browser", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
        : ["/usr/bin/brave-browser", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"];
  return c.find((p) => fs.existsSync(p)) || null;
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });

/** Evaluates an expression in the page via CDP; resolves the value or null. */
async function evaluate(wsUrl, expression) {
  return new Promise((resolve) => {
    let done = false;
    const ws = new WebSocket(wsUrl);
    const finish = (v) => {
      if (done) return;
      done = true;
      try { ws.close(); } catch {}
      resolve(v);
    };
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id === 1) finish(d.result?.result?.value ?? null);
    };
    ws.onerror = () => finish(null);
    setTimeout(() => finish(null), 4000);
  });
}

async function browserLogin({ timeoutMs, onStatus }) {
  const exe = findBrowser();
  if (!exe) return null;
  const port = await freePort();
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const proc = spawn(exe, [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1", `--user-data-dir=${PROFILE_DIR}`, "--no-first-run", "--no-default-browser-check", "--new-window", LOGIN_URL], {
    stdio: "ignore",
    detached: false,
  });
  onStatus(`Opened a Just Eat sign-in window (${path.basename(exe)}). Log in there as normal.`);
  const end = Date.now() + timeoutMs;
  let closed = false;
  proc.on("exit", () => (closed = true));
  try {
    while (Date.now() < end && !closed) {
      await sleep(1500);
      let pages;
      try {
        pages = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).filter((t) => t.type === "page" && /just-eat\.co\.uk/.test(t.url));
      } catch {
        continue;
      }
      for (const p of pages) {
        const tok = await evaluate(p.webSocketDebuggerUrl, `(() => { try { return JSON.parse(localStorage[${JSON.stringify(STORAGE_KEY)}]).refresh_token || null } catch { return null } })()`);
        if (tok && TOKEN_RE.test(tok)) {
          try {
            await refreshAccessToken(tok); // saves only if Just Eat accepts it
            return { ok: true, message: `Logged in to Just Eat. Tokens saved to ${TOKEN_FILE}.` };
          } catch (e) {
            onStatus(`Login not usable yet (${e.status || e.message}). Still waiting...`);
          }
        }
      }
    }
    return { ok: false, message: closed ? "The sign-in window was closed before you logged in." : "Timed out waiting for you to log in." };
  } finally {
    if (!closed) try { proc.kill(); } catch {}
  }
}

// ---------------- clipboard fallback ----------------
const run = (cmd, args, input) =>
  new Promise((resolve) => {
    const p = execFile(cmd, args, { windowsHide: true, timeout: 5000 }, (err, out) => resolve(err ? null : String(out)));
    if (input != null) p.stdin.end(input);
  });

async function readClipboard() {
  if (process.platform === "win32") return run("powershell.exe", ["-NoProfile", "-Command", "Get-Clipboard -Raw"]);
  if (process.platform === "darwin") return run("pbpaste", []);
  return (await run("wl-paste", ["-n"])) ?? run("xclip", ["-selection", "clipboard", "-o"]);
}

async function writeClipboard(text) {
  if (process.platform === "win32") return run("powershell.exe", ["-NoProfile", "-Command", "$input | Set-Clipboard"], text);
  if (process.platform === "darwin") return run("pbcopy", [], text);
  return (await run("wl-copy", [], text)) ?? run("xclip", ["-selection", "clipboard"], text);
}

function openDefaultBrowser(url) {
  const [cmd, args] = process.platform === "win32" ? ["cmd.exe", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } catch {}
}

async function clipboardLogin({ timeoutMs, onStatus }) {
  await writeClipboard(SNIPPET);
  openDefaultBrowser(LOGIN_URL);
  onStatus("No Brave/Chrome/Edge found. Log in on just-eat.co.uk, press F12, open Console, paste (Ctrl+V) and press Enter.");
  const tried = new Set([SNIPPET]);
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const text = (await readClipboard()) || "";
    const clip = text.split(/\r?\n/).map((l) => l.trim().replace(/^"|"$/g, "")).find((l) => TOKEN_RE.test(l));
    if (clip && !tried.has(clip)) {
      tried.add(clip);
      try {
        await refreshAccessToken(clip);
        await writeClipboard(" ");
        return { ok: true, message: `Logged in to Just Eat. Tokens saved to ${TOKEN_FILE}.` };
      } catch (e) {
        onStatus(`That clipboard text wasn't a working token (${e.status || e.message}). Still waiting...`);
      }
    }
    await sleep(1500);
  }
  return { ok: false, message: "Timed out waiting for the token. Run the login again when you're ready." };
}

/** Opens a sign-in window and waits (up to timeoutMs) for you to log in. Resolves { ok, message }. */
export async function autoLogin({ timeoutMs = 600_000, onStatus = () => {} } = {}) {
  return (await browserLogin({ timeoutMs, onStatus })) || clipboardLogin({ timeoutMs, onStatus });
}
