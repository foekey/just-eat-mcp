// The address the MCP works from: one of your saved Just Eat addresses, or any UK postcode.
// Kept in a local, git-ignored file so it survives restarts. With nothing chosen, the
// account's default delivery address is used.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "./debug.js";
import { API, TENANT, request } from "./client.js";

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
    lines: { line1: x.Line1, line2: x.Line2 || "", line3: x.Line3 || "", city: x.City },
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

/** Looks an address up with Just Eat's own geocoder (the same call its checkout makes). */
export async function geocode({ line1, line2 = "", city, postcode }) {
  const g = await request(`${API}/geocode/${TENANT}`, { auth: true, query: { line1, line2, city, postcode, noPostcodeFilter: "true" } });
  const [lng, lat] = g?.geometry?.coordinates || [];
  if (lat == null) throw new Error(`Just Eat couldn't find "${[line1, city, postcode].filter(Boolean).join(", ")}". Check the street and postcode.`);
  const sa = g.properties?.structuredAddress || {};
  return { lat, lng, area: sa.adminAreaLevel1 || "England", city: sa.city || city, postcode: sa.postcode || postcode };
}

/**
 * Points a checkout at a delivery address (what "Add a new address" does on the site).
 * This only affects that order; Just Eat's saved address book can't be edited through its API.
 */
export async function setCheckoutAddress(basketId, a) {
  const geo = a.lat != null ? a : { ...a, ...(await geocode(a)) };
  const value = {
    geolocation: { latitude: geo.lat, longitude: geo.lng },
    address: {
      locality: a.city,
      lines: [a.line1, a.line2, a.line3].filter(Boolean),
      postalCode: a.postcode,
      administrativeArea: geo.area || "England",
      additionalInformation: { entrance: "", floor: "", door: "", companyName: "", block: "", flatNumber: "", intercom: "", apartmentName: "", accessCode: "" },
    },
  };
  await request(`${API}/checkout/${TENANT}/${basketId}`, { auth: true, method: "PATCH", body: [{ op: "add", path: "/fulfilment/location", value }] });
  log("location", `checkout ${basketId} delivery set to ${a.postcode}`);
}