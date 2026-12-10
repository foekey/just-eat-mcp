// npm run login - opens a Just Eat sign-in window; log in as normal and it saves the login by itself.
import { autoLogin } from "./autologin.js";

console.log("Opening a Just Eat sign-in window. Log in there as normal (waits up to 10 minutes).\n");
const r = await autoLogin({ onStatus: (m) => console.log(m) });
console.log(`\n${r.message}`);
process.exit(r.ok ? 0 : 1);