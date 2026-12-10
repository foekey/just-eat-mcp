// npm run login - hands-free: no token pasting into this window.
import { autoLogin } from "./autologin.js";

console.log(`
Opening Just Eat in your browser. The console line is already on your clipboard.

  1. Log in on just-eat.co.uk if you aren't already.
  2. Press F12 -> Console, paste (Ctrl+V) and press Enter.
     (If Chrome/Brave asks, type "allow pasting" first.)

This window picks the token up from your clipboard by itself (waits up to 10 minutes).
Don't copy anything else until it says "Logged in".
`);
const r = await autoLogin({ onStatus: (m) => console.log(m) });
console.log(`\n${r.message}`);
process.exit(r.ok ? 0 : 1);
