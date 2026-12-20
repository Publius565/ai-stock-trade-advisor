<!-- This repository is public. Do not describe a weakness that is still live. -->

## What and why


## How it was checked


## Security

See [docs/SECURITY_STANDARD.md](https://github.com/Publius565/ai-stock-trade-advisor/blob/master/docs/SECURITY_STANDARD.md).

- [ ] **High-risk area?** Sign-in, permissions, orders, limits, secrets, migrations, workflows, packages, outside services or model input. If yes: what could go wrong, and which test covers it?
- [ ] New or changed routes check the login, the permission and the owner, with a test
- [ ] New input is checked on the server for type, range and size
- [ ] An error or missing setting stops the action instead of weakening it
- [ ] No secrets or personal data in code, logs, errors or this text
- [ ] Paper trading only: the real-money gate is still closed
