# Agent Green: rules for agents

Paper-trading project with two separate codebases:

- `cloud/trade/`: Cloudflare Worker, React UI and D1 database. **This is the active one.** Start with its [README](cloud/trade/README.md) and the [bot strategy](docs/BOT_STRATEGY.md).
- `src/`, `main.py`, `run_ui.py`: the older Python desktop app. Frozen: do not change it.

## Hard rules

1. **Paper only** while the gate in rule 9 is closed. Never use live Alpaca keys or the live endpoint, and never weaken `assertPaperOnly` in `cloud/trade/src/worker/lib/broker.ts`.
2. **Nothing remote without Blake's OK each time:** no `wrangler deploy`, no `--remote` database command, no `wrangler secret put`.
3. **Own database only.** Never bind another project's database.
4. **This repository is public.** Commit no secrets, account IDs, private plans or unfixed security findings. Blake types keys into `cloud/trade/.dev.vars` himself.
5. **Branch, then pull request.** Never push to `master`. Blake merges.
6. **The strategy is fixed during a run.** Changing the rule in `strategy.ts` means updating `docs/BOT_STRATEGY.md` and starting a new run.
7. **Never pass off invented prices as real.** With Alpaca keys set, a failing quote is an error, not a reason to use simulated data.
8. **Security first.** Follow the [security standard](docs/SECURITY_STANDARD.md) for every change. It lists the high-risk areas, which need a note on what could go wrong, tests of the abuse, and a second review. Never weaken or skip a check to make something work: stop and ask.
9. **The real-money gate is closed.** Only Blake opens it, as the standard describes. Until then add no live keys, live address or live mode, even switched off.
10. **Help changes with the app.** A change to how the app behaves updates its topic in `cloud/trade/src/web/help/` in the same pull request. The tests notice a missing page, service, table or key, but not an explanation that has become wrong. The repository is public, so Help holds nothing private.

How to report a problem is in [SECURITY.md](SECURITY.md).

## Checks before any commit

```bash
cd cloud/trade
npm run check        # types and tests
npm run build:web
npm audit --audit-level=high
npm audit signatures
```

For a change to the loop, broker or orders, also run the app (`npm run preview`) and trigger the schedule as the README shows. The unit tests alone missed two design flaws that a full simulated day exposed.

## Alpaca

Read Alpaca's current documentation before changing broker code; do not rely on remembered parameter names. Overnight orders must be limit orders with `extended_hours`.
