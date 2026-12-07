import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, getToken, setToken } from './api';
import type { Team, User } from './types';

interface AuthState {
  user: User | null;
  teams: Team[];
  /** The team whose incidents are shown in the list */
  currentTeam: Team | undefined;
  setCurrentTeamId: (id: string) => void;
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  register: (name: string, email: string, password: string, teamName?: string) => Promise<void>;
  logout: () => void;
  /** Reload the user and their team memberships (e.g. after a role change). */
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);
const TEAM_KEY = 'warroom.team';

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [teams, setTeams] = useState<Team[]>([]);
  const [loading, setLoading] = useState(true);
  const [currentTeamId, setCurrentTeamIdState] = useState<string | null>(() => {
    try {
      return localStorage.getItem(TEAM_KEY);
    } catch {
      return null;
    }
  });

  const setCurrentTeamId = (id: string) => {
    setCurrentTeamIdState(id);
    try {
      localStorage.setItem(TEAM_KEY, id);
    } catch {
      /* storage unavailable */
    }
  };
  const currentTeam = teams.find((t) => t.id === currentTeamId) ?? teams[0];

  const loadMe = useCallback(async () => {
    if (!getToken()) {
      setLoading(false);
      return;
    }
    try {
      const me = await api<{ user: User; teams: Team[] }>('/auth/me');
      setUser(me.user);
      setTeams(me.teams);
    } catch {
      setToken(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadMe();
  }, [loadMe]);

  const login = async (email: string, password: string) => {
    const res = await api<{ token: string }>('/auth/login', { method: 'POST', body: { email, password } });
    setToken(res.token);
    await loadMe();
  };

  const register = async (name: string, email: string, password: string, teamName?: string) => {
    const res = await api<{ token: string }>('/auth/register', {
      method: 'POST',
      body: { name, email, password, teamName: teamName || undefined },
    });
    setToken(res.token);
    await loadMe();
  };

  const logout = () => {
    setToken(null);
    setUser(null);
    setTeams([]);
  };

  return (
    <AuthContext.Provider value={{ user, teams, currentTeam, setCurrentTeamId, loading, login, register, logout, refresh: loadMe }}>{children}</AuthContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
