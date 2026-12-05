import type { ReactNode } from 'react';
import { Link, Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from './auth';
import AuthPage from './pages/AuthPage';
import IncidentList from './pages/IncidentList';
import IncidentRoom from './pages/IncidentRoom';

function Shell({ children }: { children: ReactNode }) {
  const { user, teams, currentTeam, setCurrentTeamId, logout } = useAuth();
  return (
    <div className="shell">
      <header className="topbar">
        <Link to="/" className="brand">
          <span className="brand-dot" aria-hidden="true" />
          War Room
        </Link>
        <div className="topbar-right">
          {teams.length > 1 ? (
            <select
              className="team-select"
              value={currentTeam?.id}
              onChange={(e) => setCurrentTeamId(e.target.value)}
              aria-label="Current team"
            >
              {teams.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          ) : (
            <span className="muted">{currentTeam?.name}</span>
          )}
          <span className="avatar" title={user?.name}>
            {user?.name.slice(0, 1).toUpperCase()}
          </span>
          <button className="btn-ghost" onClick={logout}>
            Log out
          </button>
        </div>
      </header>
      <main className="content">{children}</main>
    </div>
  );
}

function Protected({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return <div className="center muted">Loading…</div>;
  if (!user) return <Navigate to="/login" replace />;
  return <Shell>{children}</Shell>;
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<AuthPage mode="login" />} />
      <Route path="/register" element={<AuthPage mode="register" />} />
      <Route
        path="/"
        element={
          <Protected>
            <IncidentList />
          </Protected>
        }
      />
      <Route
        path="/incidents/:id"
        element={
          <Protected>
            <IncidentRoom />
          </Protected>
        }
      />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
