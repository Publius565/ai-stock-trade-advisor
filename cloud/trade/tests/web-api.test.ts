import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What the page does when a sign-in runs out: the app's own, or Cloudflare Access's. */
let api: typeof import("../src/web/api");
let reloads: number;
let events: string[];
let reply: () => Response;
const fromAccess = () => new Response("", { status: 401 });
const fromApp = (status = 401) => Response.json({ error: "Unauthorized" }, { status, headers: { "X-Agent-Green": "1" } });

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ now: new Date("2026-12-22T15:00:00Z"), toFake: ["Date"] });
  reloads = 0;
  events = [];
  const stored = new Map<string, string>();
  vi.stubGlobal("sessionStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v) });
  vi.stubGlobal("window", { location: { reload: () => void reloads++ }, dispatchEvent: (e: Event) => events.push(e.type) });
  vi.stubGlobal("fetch", vi.fn(async () => reply()));
  api = await import("../src/web/api");
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("when the Cloudflare sign-in has run out", () => {
  beforeEach(() => { reply = fromAccess; });

  it("reloads for a read, once a minute at most", async () => {
    await expect(api.api.getBot(false)).rejects.toThrow(/Cloudflare sign-in has ended/);
    await expect(api.api.getBot(false)).rejects.toThrow(/Reload the page/);
    expect(reloads).toBe(1);
    vi.setSystemTime(Date.now() + 61_000);
    await expect(api.api.getBot(false)).rejects.toThrow();
    expect(reloads).toBe(2);
    expect(events).toEqual([]);
  });

  it("says that Stop did not happen, and keeps saying it", async () => {
    for (const press of [api.api.stopBot, api.api.sellOut, api.api.logoutEverywhere]) {
      await expect(press()).rejects.toThrow(/^Not done/);
    }
    // The page refreshes itself after every press. That must not wipe the message.
    await expect(api.api.getBot(false)).rejects.toThrow(/^Not done/);
    expect(reloads).toBe(0);
  });
});

it("asks for a sign-in, without a reload, when the app's own session has ended", async () => {
  reply = fromApp;
  await expect(api.api.stopBot()).rejects.toThrow("Unauthorized");
  expect(events).toEqual([api.SIGNED_OUT]);
  expect(reloads).toBe(0);
});

it("sends the header that makes Cloudflare Access answer 401", async () => {
  reply = () => Response.json({ ok: true }, { headers: { "X-Agent-Green": "1" } });
  await api.api.stopBot();
  await api.api.login("a@example.com", "x");
  await api.api.getResults(); // the Home page's request
  for (const [, init] of vi.mocked(fetch).mock.calls) expect(init!.headers).toMatchObject({ "X-Requested-With": "XMLHttpRequest" });
  expect(vi.mocked(fetch).mock.calls[1]![1]!.headers).toMatchObject({ "Content-Type": "application/json" });
});
