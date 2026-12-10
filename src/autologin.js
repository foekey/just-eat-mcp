// Login: opens a separate browser window (its own profile, so it doesn't share or clash with
// your normal browser login), you sign in to Just Eat as usual, and the server reads the
// login from that window by itself, saves it and closes the window. The token is never shown
// to the model. If no Chromium browser (Brave, Chrome, Edge) is installed, it falls back to the
// clipboard method: run a one-line console snippet on just-eat.co.uk.
import { execFile, spawn } from "node:child_process";
import { adoptTokens, saveBrowserUser, refreshAccessToken, API, TOKEN_FILE } from "./client.js";
import { launch, sleep } from "./browser.js";
import { log } from "./debug.js";

export const STORAGE_KEY = "oidc.user:https://auth.just-eat.co.uk:consumer_web_je";
export const SNIPPET = `copy(JSON.parse(localStorage['${STORAGE_KEY}']).refresh_token)`;
const LOGIN_URL = "https://www.just-eat.co.uk/account/login";
const TOKEN_RE = /^[A-Za-z0-9_-]{30,200}$/;
export const READ_TOKEN_JS = `(() => { try { return JSON.parse(localStorage[${JSON.stringify("oidc.user:https://auth.just-eat.co.uk:consumer_web_je")}]).refresh_token || null } catch { return null } })()`;

// ---------------- browser window ----------------
async function browserLogin({ timeoutMs, onStatus }) {
  const b = await launch({ url: LOGIN_URL });
  log("login", b ? `window opened (${b.exe})` : "no Chromium browser found; using clipboard fallback");
  if (!b) return null;
  // Drop any stale copy of the login first, so only a real, current website session is picked up.
  try {
    const first = await b.firstPage();
    for (let i = 0; i < 40 && !(await first.eval("location.host.includes('just-eat')").catch(() => false)); i++) await sleep(250);
    await first.eval(`localStorage.removeItem(${JSON.stringify(STORAGE_KEY)}); location.reload(); true`).catch(() => {});
    first.close();
  } catch {}
  onStatus(`Opened a Just Eat sign-in window (${b.exe.split(/[\\/]/).pop()}). Log in there as normal.`);
  const end = Date.now() + timeoutMs;
  try {
    while (Date.now() < end && !b.exited) {
      await sleep(1500);
      for (const t of (await b.targets()).filter((t) => /just-eat\.co\.uk/.test(t.url))) {
        const p = b.page(t);
        const user = await p.eval(`(() => { try { return JSON.parse(localStorage[${JSON.stringify(STORAGE_KEY)}]) } catch { return null } })()`).catch(() => null);
        const tok = user?.refresh_token;
        p.close();
        if (tok && TOKEN_RE.test(tok)) {
          try {
            // Take the window's login as-is (spending its refresh token here would race the website,
            // which rotates it), check it with a read-only call, then close the window.
            const res = await fetch(`${API}/consumer/me/orders/uk?pageSize=1`, { headers: { Authorization: `Bearer ${user.access_token}`, "Accept-Tenant": "uk" } });
            log("login", `found website login; check call -> ${res.status}`);
            if (!res.ok) throw Object.assign(new Error(String(res.status)), { status: res.status });
            adoptTokens(user);
            saveBrowserUser(user); // lets the cash-check window be signed in later
            return { ok: true, message: `Logged in to Just Eat. Tokens saved to ${TOKEN_FILE}.` };
          } catch (e) {
            onStatus(`Login not usable yet (${e.status || e.message}). Still waiting...`);
          }
        }
      }
    }
    log("login", b.exited ? "window closed before login" : "timed out");
    return { ok: false, message: b.exited ? "The sign-in window was closed before you logged in." : "Timed out waiting for you to log in." };
  } finally {
    b.close();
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
