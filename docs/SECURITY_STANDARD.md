# Security standard

How Agent Green is built and changed. It trades on paper today and may trade real money one day, so it is held to the standard of an app that can lose money. If security and speed conflict, security wins.

This repository is public. This page says what the app must do. Known gaps are tracked privately, never here.

## Principles

1. **Deny by default.** Every route, setting and connection is closed unless there is a reason to open it.
2. **Fail closed.** A missing secret, a wrong setting or an error stops new orders. It never falls back to something weaker.
3. **Least access.** People, keys, agents and workflows get only what their job needs.
4. **More than one layer.** No single mistake or stolen password should be enough to place an order.
5. **Trust nothing from outside.** Requests, market data, news and AI answers are checked before use.
6. **AI does not hold the controls.** Claude may describe or suggest. Fixed code decides, and enforces the limits.
7. **Leave a trail.** Sign-ins, setting changes and orders can be traced afterwards.
8. **Prove it.** A control counts only when a test or a check shows it works.

## Frameworks

| Framework | Used for |
|---|---|
| [OWASP ASVS 5.0](https://github.com/OWASP/ASVS/tree/v5.0.0/5.0) | The checklist for the app. Level 2 throughout. Level 3 for sign-in, sessions, permissions, secrets and orders before real money |
| [NIST SSDF 1.1](https://csrc.nist.gov/pubs/sp/800/218/final) (SP 800-218) | How we work: prepare, protect the code, build it securely, respond to problems |
| [OWASP Top 10:2025](https://top10.owasp.org/2025/) and [API Security Top 10:2023](https://api-security.owasp.org/) | What each review looks for |
| [OWASP Top 10 for LLM Applications 2026](https://genai.owasp.org/top-10-for-llm-applications-2026/) | Anything that uses Claude or another model |
| [FINRA Regulatory Notice 15-09](https://www.finra.org/rules-guidance/notices/15-09) | Trading controls. It is written for brokerage firms, not personal accounts. We copy the parts that fit |

Following these is not a certification, and nobody outside the project has audited it.

## How every change is made

1. Branch, then pull request. Nothing goes straight to `master`.
2. All checks pass: types, tests, build, known vulnerabilities, package sources and signatures, new-package review, code scan and secret scan. A failing check must block the merge, through the branch rules for `master`. Never switch one off to get a change through.
3. The pull request answers the security questions in its template.
4. Blake merges and deploys.

### High-risk changes

These areas need more:

- sign-in, sessions, permissions
- orders, the broker, limits, the bot's loop and its rule
- secrets, settings, database migrations
- workflows, new packages, new outside services
- anything that feeds outside text to a model, or uses its answer

For these, also:

1. **Before coding,** write down what could go wrong and who could cause it, in a few lines. If that reveals a live weakness, keep it out of the pull request until it is fixed.
2. **Test the abuse,** not only the normal case: signed out, wrong user, bad values, repeated requests, the outside service failing half way.
3. **Get a second review** from a reviewer that did not write the change, such as `/security-review` in a fresh session.
4. **For orders, the broker or the loop,** run a full simulated day before asking for a merge.

## What the app must do

The numbers are ASVS 5.0 chapters.

| Area | Rule |
|---|---|
| Sign-in (V6) | A second factor in front of the app. Attempts limited. The same answer for a wrong password and an unknown email. No demo accounts when hosted |
| Sessions (V7) | Random tokens, stored hashed, with idle and absolute limits. Signing out really ends the session |
| Permissions (V8) | Checked on the server for every route and every record. A test checks that every route asks for a login. Permission and owner checks need their own tests |
| Input (V1, V2) | Type, range and size checked on the server. SQL always uses bound values |
| Browser (V3) | Strict content policy, HTTPS only, locked-down cookies. Changes are accepted only from the app's own pages |
| Secrets (V13) | Blake enters them. They live only in Cloudflare secrets and the ignored `.dev.vars`. Never in code, logs, errors or chat |
| Outside services (V13) | A fixed list. The server uses Alpaca's paper and data addresses, Alpha Vantage, the Claude API, Cloudflare Workers AI, Cloudflare Email and Cloudflare Access's public keys. Pages load Google Fonts. Stock symbols link to Stock Analysis, which the app never contacts. No address ever comes from user input |
| Data (V14) | Private answers are never cached. Claude gets no names, email addresses, account numbers or keys |
| Packages (V15) | Exact versions in the lockfile, from the npm registry only. Actions pinned to a checked commit |
| Logs and errors (V16) | Sign-ins, refusals, setting changes and orders are logged, without secrets. Strangers see no error details |

### Models

- A model gets no tools that can trade, change settings, send messages or read secrets.
- Its answer must fit a fixed form. It is shown as text, never as HTML, a link to follow or an instruction. Fixed code may link a stock symbol in it, only one the app already knows, to an address that code makes.
- Every call has a spending limit, and nobody can trigger one without signing in.

### Trading

- **Limits sit apart from the strategy.** The size of one holding and the number of buys in a day are capped by code that the strategy cannot change.
- **The owner can stop the bot in one step.** Stopping it blocks its new orders and cancels its open ones.
- **Exits are never blocked** by a limit on buying.
- **Every order is sent once.** A timeout is followed up, not repeated blindly.
- **The broker's records win.** Stored orders and positions are compared with them, and a mismatch is reported.
- **Every decision is logged** with the prices it saw. Invented prices are always labelled.

## The real-money gate

**Status: closed.** The app trades on paper only. It refuses to start if its broker address is anything else.

Only Blake can open the gate, in two stages. Each stage is its own pull request that changes the paper-only rules and nothing else. Until stage 1 is approved, no agent may add live keys, a live address or a live mode.

### Stage 1: before any live code is merged

- [ ] No open gap at ASVS level 2, and none at level 3 for sign-in, sessions, permissions, secrets and orders.
- [ ] No open critical, high or medium finding.
- [ ] The strategy has finished a full paper run and met the pass mark set before it started.
- [ ] Blake has decided whether the repository should stay public.
- [ ] **Limits cover every order.** Each limit applies to manual and bot orders alike, in the one function all orders pass through. Stop blocks and cancels both.
- [ ] **Hard caps** on the value of one order, total exposure, orders per minute and per day, and loss per day. Reaching one stops new buying and never blocks an exit.
- [ ] Orders too far from the current price, duplicates and unlisted symbols are refused.
- [ ] **No borrowing or short selling.** The app checks that the account is set that way before it trades, and refuses to sell more than it holds.
- [ ] Stored positions are compared with Alpaca's at every check. A mismatch stops new buying and alerts Blake.
- [ ] **The app checks the second factor itself.** It verifies Cloudflare Access's signed token (signature, audience and expiry) on every hostname, and refuses requests without one.
- [ ] **A monitor outside this Worker** alerts Blake when checks stop.
- [ ] Failure drills passed on paper: Alpaca down, stale prices, a crash part-way through an order, a stolen session, and Stop with orders open.

Live code is then merged switched off, with no keys.

### Stage 2: before the first live order

- [ ] Live has its own deployment, database and keys. The paper copy never holds a live key.
- [ ] Going live takes two separate settings. If either is missing or wrong, nothing trades.
- [ ] No agent or workflow can read live keys or deploy the live copy.
- [ ] Starting live trading or raising a limit asks for the second factor again.
- [ ] A second factor also protects the GitHub, Cloudflare, Alpaca, Claude and email accounts behind the app.
- [ ] Someone qualified, who did not build it, has tested the app with the live code in it, and what they found is fixed.
- [ ] Test alerts arrived for an order, a limit reached, a new sign-in and a failed check.
- [ ] Blake has practised stopping from Alpaca's own site, with the app switched off.
- [ ] Blake has checked the tax and account rules with a qualified professional.
- [ ] Blake has written down the dollar amount for the first run and the loss that ends it. It is money Blake can afford to lose.

## When something goes wrong

1. **Stop trading:** Stop on the Bot page, or cancel and close at Alpaca if the app cannot be trusted.
2. **Replace the key first,** then investigate. At Alpaca, regenerating a key pair ends the old one at once.
3. **End every session** and change the password.
4. **Compare** orders and positions at Alpaca with the app's records.
5. **Write down** what happened privately, fix it, and add a test that would have caught it.

| Severity | Fix within |
|---|---|
| Critical | 48 hours |
| High | 7 days |
| Medium | 30 days |
| Low | Next milestone |

The same times apply to packages with known vulnerabilities.

## Regular checks

- **Every deploy:** headers, and a refusal without a login, on the hosted app.
- **Monthly:** security alerts, sign-ins, who and what has access.
- **Every quarter, and before the gate opens:** go through ASVS again, practise the steps above, and check this page against the current versions of the frameworks.
