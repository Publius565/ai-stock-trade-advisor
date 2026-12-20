// Creates (or resets the password of) an Agent Green login.
//   npm run user:create              -> the hosted database
//   npm run user:create -- --local   -> the local one
// The password is typed here, hashed on this computer, and never printed or stored in plain text.
import { spawnSync } from "node:child_process";
import { webcrypto } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";

const ITERATIONS = 100_000;
const target = process.argv.includes("--local") ? "--local" : "--remote";

let hidden = false;
const output = new Writable({
  write(chunk, _encoding, done) {
    if (!hidden) process.stdout.write(chunk);
    done();
  },
});
const rl = createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY });
const lines = rl[Symbol.asyncIterator]();
async function ask(label, secret = false) {
  process.stdout.write(label);
  hidden = secret;
  const { value } = await lines.next();
  hidden = false;
  if (secret) process.stdout.write("\n");
  return value ?? "";
}

const email = (await ask("Email: ")).trim().toLowerCase();
const password = await ask("Password (12 characters or more, not shown): ", true);
const again = await ask("Same password again: ", true);
rl.close();

if (!/^[^\s@']+@[^\s@']+\.[^\s@']+$/.test(email)) fail("That is not a valid email address.");
if (password.length < 12) fail("The password needs 12 characters or more.");
if (password !== again) fail("The passwords do not match.");

const hex = (bytes) => Buffer.from(bytes).toString("hex");
const salt = webcrypto.getRandomValues(new Uint8Array(16));
const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
const bits = await webcrypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: ITERATIONS, hash: "SHA-256" }, key, 256);
const hash = `${ITERATIONS.toString(16)}:${hex(salt)}:${hex(bits)}`;
const id = `user_${webcrypto.randomUUID().replaceAll("-", "")}`;
const now = new Date().toISOString();

const sql = `
INSERT INTO users (id, email, email_verified, role, created_at, updated_at)
  VALUES ('${id}', '${email}', 1, 'user', '${now}', '${now}')
  ON CONFLICT(email) DO NOTHING;
INSERT INTO user_credentials (user_id, password_hash, created_at, updated_at)
  SELECT id, '${hash}', '${now}', '${now}' FROM users WHERE email = '${email}'
  ON CONFLICT(user_id) DO UPDATE SET password_hash = excluded.password_hash, updated_at = excluded.updated_at;
INSERT INTO app_memberships (id, user_id, app_id, role, permissions_json)
  SELECT 'mem_' || id, id, 'trade', 'trader', '{"paper_trade":true}' FROM users WHERE email = '${email}'
  ON CONFLICT(user_id, app_id) DO NOTHING;
DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = '${email}');
`;

const dir = mkdtempSync(join(tmpdir(), "agent-green-"));
const file = join(dir, "user.sql");
let status = 1;
try {
  writeFileSync(file, sql, { mode: 0o600 });
  ({ status } = spawnSync("npx", ["wrangler", "d1", "execute", "agent-green-db", target, "--yes", `--file=${file}`], {
    stdio: ["ignore", "ignore", "inherit"],
  }));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
if (status !== 0) fail("Could not save the login. See the message above.");
console.log(`Login ready for ${email} (${target.slice(2)} database).`);

function fail(message) {
  console.error(message);
  process.exit(1);
}
