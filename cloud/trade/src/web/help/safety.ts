import { FACTS as F } from "./facts";
import type { Section } from "./types";

export const SAFETY: Section = {
  title: "Sign-in and safety",
  about: "Who can get in, and why no real money is at risk",
  topics: [
    {
      id: "sign-in",
      title: "The two sign-in steps",
      terms: ["login", "password", "two-factor", "2FA", "MFA", "authenticator", "Cloudflare Access", "sign-in email", "change password"],
      body: [
        {
          steps: [
            "**Cloudflare Access** asks who you are before the app's own page appears. The app checks Cloudflare's answer itself, on every request.",
            "**Agent Green's own login** asks for your email and password.",
          ],
        },
        `Only ${F.signInsPerMinute} attempts a minute are allowed from one address. If email is set up, you get a message after every sign-in.`,
        "To change your password, run `npm run user:create` in `cloud/trade` and use the same email. That also ends every session.",
      ],
    },
    {
      id: "sessions",
      title: "Sessions and logging out",
      terms: ["log out everywhere", "signed out", "session expired", "stay signed in", "timeout"],
      body: [
        `You are signed out after ${F.idleHours} hours without use, and after ${F.sessionDays} days in any case. An open Bot page counts as use while you can see its tab.`,
        "**Log out** ends this session. **Log out everywhere** ends all of them, on every device. Use it if a sign-in was not you.",
        "Signing out does not stop the bot. It runs on its own schedule.",
      ],
    },
    {
      id: "paper-only",
      title: "Paper only",
      terms: ["real money", "live trading", "is my money safe", "real-money gate"],
      body: [
        "There is no live mode. The app only knows Alpaca's paper address, and refuses to start if it is given any other.",
        "Trading real money would need new code, a separate copy of the app with its own keys, and a long list of checks first. That list is the real-money gate in `docs/SECURITY_STANDARD.md`. It is closed, and only you can open it.",
      ],
    },
  ],
};
