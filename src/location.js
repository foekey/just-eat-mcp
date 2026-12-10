// The address the MCP works from: one of your saved Just Eat addresses, or any UK postcode.
// Kept in a local, git-ignored file so it survives restarts. With nothing chosen, the
// account's default delivery address is used.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "./debug.js";

const FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".location.json");

export function readLocation() {
  try {
    return JSON.parse(fs.readFileSync(FILE, "utf8"));
  } catch {
    return null;
  }
}

export function saveLocation(loc) {
  fs.writeFileSync(FILE, JSON.stringify({ ...loc, chosenAt: new Date().toISOString() }, null, 2));
  log("location", `switched to ${loc.source} ${loc.postcode}`);
}

export function clearLocation() {
  fs.rmSync(FILE, { force: true });
  log("location", "back to account default");
}

/** Saved addresses in a friendly shape. */
export function shapeAddresses(a) {
  const list = a?.Addresses || [];
  return list.map((x, i) => ({
    number: i + 1,
    addressId: x.AddressId,
    label: [x.Line1, x.Line2, x.Line3, x.City].filter(Boolean).join(", "),
    postcode: x.ZipCode,
    isAccountDefault: x.AddressId === a.DefaultAddress,
  }));
}

/** Finds a saved address by its number, a postcode, or any words from the address. */
export function matchAddress(list, query) {
  const q = String(query).trim().toLowerCase();
  const n = Number(q);
  if (Number.isInteger(n) && n >= 1 && n <= list.length) return list[n - 1];
  const pc = q.replace(/\s+/g, "");
  return (
    list.find((x) => String(x.postcode).replace(/\s+/g, "").toLowerCase() === pc) ||
    list.find((x) => q.split(/\s+/).every((w) => `${x.label} ${x.postcode}`.toLowerCase().includes(w))) ||
    null
  );
}
