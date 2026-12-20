import { FormEvent, useState } from "react";
import { Navigate } from "react-router-dom";
import { useAuth } from "../auth";

// The demo user only exists in the local seed data.
const LOCAL = ["localhost", "127.0.0.1"].includes(window.location.hostname);

export function LoginPage() {
  const { user, login, loading } = useAuth();
  const [email, setEmail] = useState(LOCAL ? "trader@example.com" : "");
  const [password, setPassword] = useState(LOCAL ? "password123" : "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!loading && user) return <Navigate to="/" replace />;

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(email, password);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Login failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-page">
      <form className="login-card" onSubmit={(e) => void onSubmit(e)}>
        <h1>Agent Green</h1>
        <p className="muted">Paper trading. Sign in to continue.</p>
        <label htmlFor="email">Email</label>
        <input
          id="email"
          type="email"
          autoComplete="username"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
        />
        <label htmlFor="password">Password</label>
        <input
          id="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
        />
        {error && <p className="error">{error}</p>}
        <button type="submit" disabled={busy}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
        {LOCAL && (
          <p className="muted" style={{ marginTop: "1rem", fontSize: "0.8rem" }}>
            Demo: trader@example.com / password123
          </p>
        )}
      </form>
    </div>
  );
}
