// Self-update: compares this install with GitHub and, when asked, pulls the latest
// version and reinstalls dependencies. Works for installs made with `git clone`.
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "./debug.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const run = (cmd, args, timeout = 120_000) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { cwd: ROOT, windowsHide: true, timeout, shell: process.platform === "win32" && cmd === "npm" }, (err, out, errOut) =>
      err ? reject(new Error(String(errOut || err.message).trim().split("\n").slice(-3).join(" "))) : resolve(String(out).trim()),
    ),
  );

export let lastCheck = null;

/** { current, latest, updateAvailable } - never throws for "not a git install". */
export async function checkForUpdate() {
  try {
    const current = await run("git", ["rev-parse", "--short", "HEAD"], 10_000);
    const branch = (await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], 10_000)) || "main";
    const remote = (await run("git", ["ls-remote", "origin", `refs/heads/${branch}`], 20_000)).split(/\s+/)[0]?.slice(0, 7);
    lastCheck = { current, latest: remote || null, updateAvailable: Boolean(remote && !remote.startsWith(current) && !current.startsWith(remote)), checkedAt: new Date().toISOString() };
  } catch (e) {
    lastCheck = { current: null, latest: null, updateAvailable: false, note: `Can't check for updates (${e.message}). Updates need an install made with git clone.` };
  }
  log("update", `check: current ${lastCheck.current} latest ${lastCheck.latest}${lastCheck.note ? " " + lastCheck.note : ""}`);
  return lastCheck;
}

/** Pulls the latest version. Local changes are never overwritten: the pull stops instead. */
export async function applyUpdate() {
  const before = await checkForUpdate();
  if (!before.current) return { updated: false, ...before };
  if (!before.updateAvailable) return { updated: false, message: "Already up to date.", version: before.current };
  const dirty = await run("git", ["status", "--porcelain", "--untracked-files=no"], 10_000);
  if (dirty) return { updated: false, message: "This install has local code changes, so it wasn't updated. Commit or undo them, then update again.", changedFiles: dirty.split("\n").slice(0, 10) };
  log("update", `pulling ${before.current} -> ${before.latest}`);
  await run("git", ["pull", "--ff-only"]);
  await run("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"], 300_000);
  const after = await checkForUpdate();
  return {
    updated: true,
    from: before.current,
    to: after.current,
    message: "Updated. Restart Claude or Codex (or reconnect the just-eat MCP server) to load the new version.",
  };
}
