# Security policy

Agent Green is a paper-trading project. It holds no live brokerage keys and places no real-money orders while the real-money gate in the [security standard](docs/SECURITY_STANDARD.md) is closed.

## Reporting a problem

Please do not open a public issue for a security problem. Use **Security → Report a vulnerability** on this repository's GitHub page, and include the affected file or address and the steps to reproduce it.

## Rules for this repository

How the app is built, reviewed and held to outside frameworks is in the [security standard](docs/SECURITY_STANDARD.md). The hard rules:

- **Paper trading only.** The app refuses to start unless the broker address is Alpaca's paper endpoint. Never weaken that check or add a live mode. Only Blake can change this, through the real-money gate in the standard below.
- **No secrets in git.** This repository is public. Local keys go in `cloud/trade/.dev.vars` (ignored by git); hosted keys go in with `wrangler secret put`.
- **Own database.** The app never connects to another project's database.
- **Demo users stay local.** Their passwords are public. Never run `scripts/seed-local.sql` against a hosted database.
- **Every API route needs a login**, except health and sign-in. New routes get a test for that.
- **No security findings in public.** Keep details out of issues, pull requests and commit messages until fixed.

## Checks

CI runs the tests, fails on high or critical dependency advisories, checks package signatures, reviews newly added packages, and scans the code for weaknesses and committed secrets. Actions are pinned to commit hashes. Dependabot proposes updates weekly.
