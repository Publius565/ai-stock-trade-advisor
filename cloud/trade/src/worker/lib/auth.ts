import type { AuthUser, Env, MembershipPermissions } from "../types";
import { newId, randomToken, sha256Hex, verifyPassword } from "./crypto";

const DUMMY_HASH = `186a0:${"00".repeat(16)}:${"00".repeat(32)}`;

/** A session ends this long after its last use, and in any case after SESSION_TTL_SECONDS. */
const IDLE_SECONDS = 48 * 3600;
/** How often use is written down, to save database writes. */
const SEEN_EVERY_SECONDS = 5 * 60;

type UserRow = {
  id: string;
  email: string;
  password_hash: string;
  name: string | null;
  email_verified: number;
};

type MembershipRow = {
  role: string;
  permissions_json: string;
  status: string;
};

/**
 * Adapter over Publiusly production identity (`users` + `user_credentials`)
 * plus trade-owned `app_memberships`.
 */
export class UserRepository {
  constructor(
    private db: D1Database,
    private appId: string,
  ) {}

  async findByEmail(email: string): Promise<UserRow | null> {
    return (
      (await this.db
        .prepare(
          `SELECT u.id, u.email, u.display_name AS name, u.email_verified,
                  c.password_hash
           FROM users u
           JOIN user_credentials c ON c.user_id = u.id
           WHERE u.email = ? COLLATE NOCASE
           LIMIT 1`,
        )
        .bind(email.trim())
        .first<UserRow>()) ?? null
    );
  }

  async getMembership(userId: string): Promise<MembershipRow | null> {
    return (
      (await this.db
        .prepare(
          `SELECT role, permissions_json, status
           FROM app_memberships
           WHERE user_id = ? AND app_id = ?
           LIMIT 1`,
        )
        .bind(userId, this.appId)
        .first<MembershipRow>()) ?? null
    );
  }
}

export class AuthService {
  private users: UserRepository;

  private cookieName: string;

  /** `secure` is false only on this computer, where there is no HTTPS. */
  constructor(
    private env: Env,
    private secure = true,
  ) {
    // Browsers accept a __Host- cookie only from this exact host, so no other subdomain can plant one.
    this.cookieName = secure ? "__Host-trade_session" : "trade_session";
    this.users = new UserRepository(env.DB, env.APP_ID || "trade");
  }

  parsePermissions(json: string): MembershipPermissions {
    try {
      return JSON.parse(json) as MembershipPermissions;
    } catch {
      return {};
    }
  }

  async login(
    email: string,
    password: string,
  ): Promise<
    | { ok: true; user: AuthUser; token: string; maxAge: number }
    | { ok: false; status: 401 | 403; error: string; reason: string }
  > {
    const user = await this.users.findByEmail(email);
    if (!user) {
      // Same work as a real check, so response time does not reveal which emails exist.
      await verifyPassword(password, DUMMY_HASH);
      return { ok: false, status: 401, error: "Invalid email or password", reason: "credentials" };
    }

    const valid = await verifyPassword(password, user.password_hash);
    if (!valid) {
      return { ok: false, status: 401, error: "Invalid email or password", reason: "credentials" };
    }

    // Match Publiusly: require email verification before login
    if (!user.email_verified) {
      return {
        ok: false,
        status: 403,
        error: "EmailNotVerified: please verify your email before signing in",
        reason: "email_not_verified",
      };
    }

    const membership = await this.users.getMembership(user.id);
    if (!membership || membership.status !== "active") {
      return {
        ok: false,
        status: 403,
        error: "AppAccessDenied: no active trade membership",
        reason: "no_membership",
      };
    }

    const token = randomToken();
    const tokenHash = await sha256Hex(token);
    const ttl = Number(this.env.SESSION_TTL_SECONDS || "604800");
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = now + ttl;
    const sessionId = newId("sess");

    await this.env.DB.prepare(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(sessionId, user.id, tokenHash, expiresAt, now, now)
      .run();

    return {
      ok: true,
      token,
      maxAge: ttl,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: membership.role,
        permissions: this.parsePermissions(membership.permissions_json),
      },
    };
  }

  async logout(token: string | undefined): Promise<void> {
    if (!token) return;
    const tokenHash = await sha256Hex(token);
    await this.env.DB.prepare(`DELETE FROM sessions WHERE token_hash = ?`)
      .bind(tokenHash)
      .run();
  }

  /** Ends every session of one user, on every device. */
  async logoutEverywhere(userId: string): Promise<void> {
    await this.env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(userId).run();
  }

  async resolveSession(token: string | undefined): Promise<AuthUser | null> {
    if (!token) return null;
    const tokenHash = await sha256Hex(token);
    const now = Math.floor(Date.now() / 1000);
    const row = await this.env.DB.prepare(
      `SELECT u.id, u.email, u.display_name AS name, u.email_verified,
              m.role, m.permissions_json, m.status, s.expires_at,
              COALESCE(s.last_seen_at, s.created_at) AS seen_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       JOIN app_memberships m ON m.user_id = u.id AND m.app_id = ?
       WHERE s.token_hash = ? AND u.email_verified = 1
       LIMIT 1`,
    )
      .bind(this.env.APP_ID || "trade", tokenHash)
      .first<{
        id: string;
        email: string;
        name: string | null;
        email_verified: number;
        role: string;
        permissions_json: string;
        status: string;
        expires_at: number;
        seen_at: number;
      }>();

    if (!row || row.status !== "active" || row.expires_at < now || row.seen_at < now - IDLE_SECONDS) {
      if (row) {
        await this.env.DB.prepare(`DELETE FROM sessions WHERE token_hash = ?`)
          .bind(tokenHash)
          .run();
      }
      return null;
    }
    if (row.seen_at < now - SEEN_EVERY_SECONDS) {
      await this.env.DB.prepare(`UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?`)
        .bind(now, tokenHash)
        .run();
    }

    return {
      id: row.id,
      email: row.email,
      name: row.name,
      role: row.role,
      permissions: this.parsePermissions(row.permissions_json),
    };
  }

  cookieHeader(token: string, maxAge: number): string {
    return [
      `${this.cookieName}=${token}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${maxAge}`,
      ...(this.secure ? ["Secure"] : []),
    ].join("; ");
  }

  clearCookieHeader(): string {
    return this.cookieHeader("", 0);
  }

  readCookie(header: string | null): string | undefined {
    if (!header) return undefined;
    const parts = header.split(";").map((p) => p.trim());
    for (const part of parts) {
      const eq = part.indexOf("=");
      if (eq === -1) continue;
      const name = part.slice(0, eq);
      if (name === this.cookieName) return part.slice(eq + 1);
    }
    return undefined;
  }
}

export function requirePermission(
  user: AuthUser,
  key: keyof MembershipPermissions,
): boolean {
  return Boolean(user.permissions[key]);
}

/** Removes sessions that can no longer be used. Their cookie may never come back to trigger it. */
export async function deleteOldSessions(db: D1Database, now: number): Promise<void> {
  await db
    .prepare(`DELETE FROM sessions WHERE expires_at < ? OR COALESCE(last_seen_at, created_at) < ?`)
    .bind(now, now - IDLE_SECONDS)
    .run();
}
