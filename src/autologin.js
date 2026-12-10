// Hands-free login: puts the console snippet on your clipboard, opens Just Eat,
// then watches the clipboard for the token the snippet copies and saves it.
// The token never needs to be pasted anywhere else (or shown to the model).
import { execFile, spawn } from "node:child_process";
import { refreshAccessToken, TOKEN_FILE } from "./client.js";

export const SNIPPET = `copy(JSON.parse(localStorage['oidc.user:https://auth.just-eat.co.uk:consumer_web_je']).refresh_token)`;
const LOGIN_URL = "https://www.just-eat.co.uk/account/login";
const TOKEN_RE = /^[A-Za-z0-9_-]{30,200}$/;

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

function openBrowser(url) {
  const [cmd, args] =
    process.platform === "win32" ? ["cmd.exe", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true }).unref();
  } catch {}
}

/**
 * Opens Just Eat and waits (up to timeoutMs) for a token to land on the clipboard.
 * onStatus(msg) is called with progress messages. Resolves { ok, message }.
 */
export async function autoLogin({ timeoutMs = 600_000, openSite = true, onStatus = () => {} } = {}) {
  await writeClipboard(SNIPPET);
  if (openSite) openBrowser(LOGIN_URL);
  onStatus("Waiting for the token on your clipboard...");
  const tried = new Set([SNIPPET]);
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    // Accept the token on its own, or a copied console block that contains it on its own line.
    const text = (await readClipboard()) || "";
    const clip = text.split(/\r?\n/).map((l) => l.trim().replace(/^"|"$/g, "")).find((l) => TOKEN_RE.test(l));
    if (clip && !tried.has(clip)) {
      tried.add(clip);
      try {
        await refreshAccessToken(clip); // saves only if Just Eat accepts it
        await writeClipboard(" "); // don't leave the token on the clipboard
        return { ok: true, message: `Logged in to Just Eat. Tokens saved to ${TOKEN_FILE}.` };
      } catch (e) {
        onStatus(`That clipboard text wasn't a working token (${e.status || e.message}). Still waiting...`);
      }
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return { ok: false, message: "Timed out waiting for the token. Run the login again when you're ready." };
}
