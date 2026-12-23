import { execFileSync } from "node:child_process";

type Git = (...args: string[]) => string;
const git: Git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/**
 * When the app was built and from which commit, such as "2026-12-23T12:16Z · fe209f8". The time is
 * UTC. "+changes" means that files in this folder differed from the commit.
 */
export function buildVersion(now: Date, run: Git = git): string {
  const built = `${now.toISOString().slice(0, 16)}Z`;
  try {
    const commit = run("rev-parse", "--short=7", "HEAD");
    return `${built} · ${commit}${run("status", "--porcelain", "--", ".") ? "+changes" : ""}`;
  } catch {
    return `${built} · unknown commit`; // built outside the repository
  }
}
