// Stops a deploy while the database is missing a migration. New code on an old database can
// break sign-in, and with it the Stop button, while the bot keeps trading.
//   node scripts/check-migrations.mjs            -> the hosted database (only reads)
//   node scripts/check-migrations.mjs --local    -> the local one
import { spawnSync } from "node:child_process";

const target = process.argv.includes("--local") ? "--local" : "--remote";
const { status, stdout, stderr } = spawnSync(
  "npx", ["wrangler", "d1", "migrations", "list", "agent-green-db", target], { encoding: "utf8" },
);
// Anything unexpected also stops the deploy.
if (status !== 0 || !stdout.includes("No migrations to apply")) {
  console.error(stdout + stderr);
  console.error(`The ${target.slice(2)} database is not ready. Run "npm run db:migrate:${target.slice(2)}" first, then deploy.`);
  process.exit(1);
}
console.log("Database is up to date.");
