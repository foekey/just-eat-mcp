// Version stamp + debug log. The log is a small local file (.debug.log, git-ignored) that never
// contains tokens; debug_info returns its tail so problems on someone else's machine can be read.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const LOG_FILE = path.join(ROOT, ".debug.log");
const MAX_BYTES = 512 * 1024;

const pkg = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  } catch {
    return {};
  }
})();
const commit = (() => {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, windowsHide: true, timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return "no-git";
  }
})();
export const VERSION = pkg.version || "0.0.0";
export const COMMIT = commit;
export const STAMP = `just-eat-mcp v${VERSION} (${COMMIT})`;

// Anything that looks like a token or a long secret is cut before it is written.
const redact = (s) =>
  String(s)
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "<jwt>")
    .replace(/("?(?:access_token|refresh_token|id_token|Authorization)"?\s*[:=]\s*"?)(Bearer\s+)?[^",\s}]+/gi, "$1<redacted>")
    .replace(/[A-Za-z0-9_-]{30,}/g, (m) => (/-v1$/.test(m) || !/[A-Z]/.test(m) || !/[0-9]/.test(m) ? m : "<secret>"));

let rotated = false;
export function log(area, msg, extra) {
  try {
    if (!rotated) {
      rotated = true;
      if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > MAX_BYTES) fs.renameSync(LOG_FILE, LOG_FILE + ".old");
    }
    const line = `${new Date().toISOString()} [${process.pid}] ${area}: ${redact(msg)}${extra === undefined ? "" : " " + redact(typeof extra === "string" ? extra : JSON.stringify(extra))}\n`;
    fs.appendFileSync(LOG_FILE, line);
  } catch {}
}

export function tail(lines = 80) {
  try {
    return fs.readFileSync(LOG_FILE, "utf8").trimEnd().split("\n").slice(-lines);
  } catch {
    return [];
  }
}
