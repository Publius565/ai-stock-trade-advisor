import { useState } from "react";
import { NavLink, Navigate, Route, Routes } from "react-router-dom";
import { useAuth } from "./auth";
import { LoginPage } from "./pages/LoginPage";
import { DashboardPage } from "./pages/DashboardPage";
import { HelpPage } from "./pages/HelpPage";
import { ProfilePage } from "./pages/ProfilePage";
import { WatchlistPage } from "./pages/WatchlistPage";
import { ScannerPage } from "./pages/ScannerPage";
import { TradePage } from "./pages/TradePage";
import { PositionsPage } from "./pages/PositionsPage";
import { BotPage } from "./pages/BotPage";
import { ResearchPage } from "./pages/ResearchPage";
import { NamesProvider } from "./stocks";
import { VERSION } from "./version";

function RequireAuth({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return <div className="main muted">Loading…</div>;
  if (!user) return <Navigate to="/login" replace />;
  return <>{children}</>;
}

function Shell({ children }: { children: React.ReactNode }) {
  const { user, logout } = useAuth();
  const [error, setError] = useState<string | null>(null);
  const leave = (everywhere: boolean) => {
    setError(null);
    logout(everywhere).catch(() =>
      setError(everywhere ? "Your other sessions may still be open. Try again." : "You are still signed in. Try again."),
    );
  };
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <h1 className="brand">Agent Green</h1>
        <p className="brand-sub">Trade Advisor · paper</p>
        <nav className="nav">
          <NavLink to="/" end>
            Home
          </NavLink>
          <NavLink to="/bot">Bot</NavLink>
          <NavLink to="/research">Research</NavLink>
          <NavLink to="/trade">Trade</NavLink>
          <NavLink to="/positions">Positions</NavLink>
          <NavLink to="/profile">Profile</NavLink>
          <NavLink to="/help">Help</NavLink>
        </nav>
        <div style={{ marginTop: "2rem" }}>
          <p className="muted" style={{ fontSize: "0.85rem" }}>
            {user?.email}
          </p>
          <button className="secondary" type="button" onClick={() => leave(false)}>
            Log out
          </button>
          <p style={{ marginTop: "0.5rem" }}>
            <button className="secondary" type="button" onClick={() => leave(true)}>
              Log out everywhere
            </button>
          </p>
          {error && <p className="error" role="alert">{error}</p>}
        </div>
      </aside>
      <div className="content">
        <main className="main"><NamesProvider>{children}</NamesProvider></main>
        <footer className="footer">Version {VERSION}</footer>
      </div>
    </div>
  );
}

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route
        path="/*"
        element={
          <RequireAuth>
            <Shell>
              <Routes>
                <Route path="/" element={<DashboardPage />} />
                <Route path="/bot" element={<BotPage />} />
                <Route path="/research" element={<ResearchPage />} />
                <Route path="/profile" element={<ProfilePage />} />
                <Route path="/help/*" element={<HelpPage />} />
                {/* Left out of the menu: the bot uses neither of these. */}
                <Route path="/watchlist" element={<WatchlistPage />} />
                <Route path="/scanner" element={<ScannerPage />} />
                <Route path="/trade" element={<TradePage />} />
                <Route path="/positions" element={<PositionsPage />} />
              </Routes>
            </Shell>
          </RequireAuth>
        }
      />
    </Routes>
  );
}
