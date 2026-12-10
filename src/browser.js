// Minimal Chrome DevTools Protocol driver (no extra packages). Launches Brave/Chrome/Edge
// with the MCP's own profile in .browser-profile/, so it never touches your normal browser.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const PROFILE_DIR = process.env.JUST_EAT_BROWSER_PROFILE || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".browser-profile");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function findBrowser() {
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

/** One page with a persistent DevTools connection. */
class Page {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.waiting = new Map();
    this.ready = new Promise((res, rej) => {
      this.ws.onopen = res;
      this.ws.onerror = rej;
    });
    this.ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      const w = d.id && this.waiting.get(d.id);
      if (w) {
        this.waiting.delete(d.id);
        d.error ? w.reject(new Error(d.error.message)) : w.resolve(d.result);
      }
    };
  }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => this.waiting.has(id) && (this.waiting.delete(id), reject(new Error(`${method} timed out`))), 20_000);
    });
  }
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    return r.result?.value ?? null;
  }
  async goto(url) {
    await this.send("Page.navigate", { url });
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

/**
 * Launches the browser. hidden = headless (for background checks); otherwise a normal window
 * (for logging in). Returns { pages(), firstPage(), close(), exited }.
 */
export async function launch({ url = "about:blank", hidden = false, offscreen = false } = {}) {
  const exe = findBrowser();
  if (!exe) return null;
  const port = await freePort();
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const args = [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1", `--user-data-dir=${PROFILE_DIR}`, "--no-first-run", "--no-default-browser-check"];
  if (hidden) args.push("--headless=new", "--window-size=1280,900");
  else if (offscreen) args.push("--new-window", "--window-position=-32000,-32000", "--window-size=1280,900");
  else args.push("--new-window");
  args.push(url);
  const proc = spawn(exe, args, { stdio: "ignore" });
  const b = { exe, exited: false };
  proc.on("exit", () => (b.exited = true));
  const targets = async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).filter((t) => t.type === "page");
  b.targets = async () => {
    try {
      return await targets();
    } catch {
      return [];
    }
  };
  b.firstPage = async () => {
    for (let i = 0; i < 40 && !b.exited; i++) {
      const t = (await b.targets())[0];
      if (t) return new Page(t.webSocketDebuggerUrl);
      await sleep(250);
    }
    throw new Error("Browser didn't start.");
  };
  b.page = (t) => new Page(t.webSocketDebuggerUrl);
  b.close = () => {
    if (!b.exited) try { proc.kill(); } catch {}
  };
  return b;
}
