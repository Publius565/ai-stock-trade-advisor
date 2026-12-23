import { describe, expect, it } from "vitest";
import { buildVersion } from "../scripts/version";

const NOW = new Date("2026-12-23T12:16:59.999Z");
const git = (status: string) => (...args: string[]) => (args[0] === "rev-parse" ? "fe209f8" : status);

describe("the version in the footer", () => {
  it("is the build's time in UTC and its commit", () => {
    expect(buildVersion(NOW, git(""))).toBe("2026-12-23T12:16Z · fe209f8");
  });

  it("says when the files were not the ones in that commit", () => {
    expect(buildVersion(NOW, git(" M src/web/App.tsx"))).toBe("2026-12-23T12:16Z · fe209f8+changes");
  });

  it("does not stop the build outside the repository", () => {
    expect(buildVersion(NOW, () => { throw new Error("not a git repository"); })).toBe("2026-12-23T12:16Z · unknown commit");
  });

  it("reads the real commit, where there is one", () => {
    expect(buildVersion(NOW)).toMatch(/^2026-12-23T12:16Z · ([0-9a-f]{7,}(\+changes)?|unknown commit)$/);
  });
});
