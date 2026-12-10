// npm run update - pulls the latest version from GitHub and reinstalls dependencies.
import { applyUpdate } from "./update.js";

const r = await applyUpdate();
console.log(r.message || (r.updated ? `Updated ${r.from} -> ${r.to}` : JSON.stringify(r, null, 1)));
if (r.updated) console.log(`Updated ${r.from} -> ${r.to}.`);
process.exit(r.updated || r.message === "Already up to date." ? 0 : 1);