/** Written in by the build: see scripts/version.ts. Missing in tests. */
declare const __APP_VERSION__: string | undefined;

export const VERSION = typeof __APP_VERSION__ === "undefined" ? "not built" : __APP_VERSION__;
