import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, getToken } from '../api';
import { useAuth } from '../auth';
import { Avatar } from '../components/Avatar';
import type { Member, Team } from '../types';

type Role = Team['role'];

interface AuditEvent {
  seq: number;
  id: string;
  kind: string;
  body: string;
  occurredAt: string;
  incident: { id: string; ref: number; title: string };
  author: { id: string; name: string; email: string } | null;
}

const EVENT_KINDS = [
  'declared',
  'status_changed',
  'severity_changed',
  'commander_changed',
  'note',
  'task_added',
  'task_completed',
  'chat_pinned',
  'published',
  'unpublished',
  'public_update',
];

const label = (kind: string) => kind.replace(/_/g, ' ');

export default function TeamPage() {
  const { user, currentTeam, refresh } = useAuth();
  const myRole = currentTeam?.role ?? 'member';
  const canManage = myRole === 'admin' || myRole === 'owner';

  if (!currentTeam) return <p className="muted">Loading…</p>;
  return (
    <div>
      <div className="page-head">
        <div>
          <h1>{currentTeam.name}</h1>
          <p className="muted">
            You are {/^[aeiou]/.test(myRole) ? 'an' : 'a'} {myRole} ·{' '}
            <a href={`/status/${currentTeam.slug}`} target="_blank" rel="noreferrer">
              Public status page ↗
            </a>
          </p>
        </div>
      </div>
      <Members teamId={currentTeam.id} myId={user!.id} myRole={myRole} onSelfChange={refresh} />
      {canManage ? (
        <AuditLog teamId={currentTeam.id} />
      ) : (
        <section className="card section-card">
          <h2>Audit log</h2>
          <p className="muted small">Only team admins and owners can view the audit log.</p>
        </section>
      )}
    </div>
  );
}

function Members({ teamId, myId, myRole, onSelfChange }: { teamId: string; myId: string; myRole: Role; onSelfChange: () => Promise<void> }) {
  const navigate = useNavigate();
  const [members, setMembers] = useState<Member[]>([]);
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');
  const canManage = myRole === 'admin' || myRole === 'owner';

  const load = useCallback(async () => {
    const res = await api<{ members: Member[] }>(`/teams/${teamId}/members`);
    const order: Record<Role, number> = { owner: 0, admin: 1, member: 2 };
    setMembers(res.members.sort((a, b) => order[a.role] - order[b.role] || a.name.localeCompare(b.name)));
  }, [teamId]);

  useEffect(() => {
    load().catch((err) => setError(err.message));
  }, [load]);

  async function act(fn: () => Promise<unknown>, affectsSelf = false) {
    setError('');
    try {
      await fn();
      if (affectsSelf) await onSelfChange();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong');
    }
  }

  const add = (e: FormEvent) => {
    e.preventDefault();
    act(async () => {
      await api(`/teams/${teamId}/members`, { method: 'POST', body: { email } });
      setEmail('');
    });
  };

  const leave = () =>
    act(async () => {
      await api(`/teams/${teamId}/members/${myId}`, { method: 'DELETE' });
      await onSelfChange();
      navigate('/');
    });

  // Mirrors the server rules so we only offer actions that will succeed
  const canEdit = (m: Member) => canManage && m.id !== myId && (m.role !== 'owner' || myRole === 'owner');
  const roleOptions: Role[] = myRole === 'owner' ? ['owner', 'admin', 'member'] : ['admin', 'member'];

  return (
    <section className="card section-card">
      <div className="card-head">
        <h2>Members</h2>
        <span className="muted small">{members.length} people</span>
      </div>
      <ul className="member-list">
        {members.map((m) => (
          <li key={m.id}>
            <Avatar name={m.name} />
            <div className="member-main">
              <div>
                {m.name} {m.id === myId && <span className="muted small">(you)</span>}
              </div>
              <div className="muted small">{m.email}</div>
            </div>
            {canEdit(m) ? (
              <>
                <select
                  className="role-select"
                  value={m.role}
                  aria-label={`Role for ${m.name}`}
                  onChange={(e) => act(() => api(`/teams/${teamId}/members/${m.id}`, { method: 'PATCH', body: { role: e.target.value } }))}
                >
                  {roleOptions.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
                <button className="btn-ghost small" onClick={() => act(() => api(`/teams/${teamId}/members/${m.id}`, { method: 'DELETE' }))}>
                  Remove
                </button>
              </>
            ) : (
              <span className={`role-tag role-${m.role}`}>{m.role}</span>
            )}
          </li>
        ))}
      </ul>
      {error && <p className="error">{error}</p>}
      <div className="member-actions">
        {canManage && (
          <form className="note-form add-member" onSubmit={add}>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="teammate@company.com" aria-label="Teammate email" required />
            <button className="btn-primary">Add member</button>
          </form>
        )}
        <button className="btn-ghost small" onClick={leave}>
          Leave team
        </button>
      </div>
    </section>
  );
}

function AuditLog({ teamId }: { teamId: string }) {
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [kind, setKind] = useState('');
  const [incident, setIncident] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const query = useCallback(
    (extra: Record<string, string> = {}) => {
      const params = new URLSearchParams({ limit: '25', ...extra });
      if (kind) params.set('kind', kind);
      const ref = incident.replace(/^inc-/i, '').trim();
      if (/^\d+$/.test(ref)) params.set('incident', ref);
      return params;
    },
    [kind, incident],
  );

  const load = useCallback(
    async (before?: number) => {
      setLoading(true);
      setError('');
      try {
        const params = query(before ? { before: String(before) } : {});
        const res = await api<{ events: AuditEvent[]; nextCursor: number | null }>(`/teams/${teamId}/audit?${params}`);
        setEvents((list) => (before ? [...list, ...res.events] : res.events));
        setCursor(res.nextCursor);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not load audit log');
      } finally {
        setLoading(false);
      }
    },
    [teamId, query],
  );

  useEffect(() => {
    load();
  }, [load]);

  // The CSV endpoint needs the auth header, so download via fetch rather than a plain link
  async function exportCsv() {
    setError('');
    try {
      const res = await fetch(`/api/teams/${teamId}/audit?${query({ format: 'csv' })}`, {
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      if (!res.ok) throw new Error('Export failed');
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = url;
      a.download = `audit-log-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Export failed');
    }
  }

  return (
    <section className="card section-card">
      <div className="card-head">
        <h2>Audit log</h2>
        <button className="btn-ghost small" onClick={exportCsv}>
          Export CSV
        </button>
      </div>
      <div className="audit-filters">
        <select value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Filter by event type">
          <option value="">All events</option>
          {EVENT_KINDS.map((k) => (
            <option key={k} value={k}>
              {label(k)}
            </option>
          ))}
        </select>
        <input value={incident} onChange={(e) => setIncident(e.target.value)} placeholder="Incident, e.g. INC-12" aria-label="Filter by incident" />
      </div>
      <div className="table-wrap">
        <table className="audit-table">
          <thead>
            <tr>
              <th>Time</th>
              <th>Incident</th>
              <th>Event</th>
              <th>By</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {events.map((e) => (
              <tr key={e.id}>
                <td className="mono muted nowrap">
                  {new Date(e.occurredAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                </td>
                <td className="nowrap">
                  <Link to={`/incidents/${e.incident.id}`} title={e.incident.title}>
                    INC-{e.incident.ref}
                  </Link>
                </td>
                <td>
                  <span className={`kind-tag kind-${e.kind}`}>{label(e.kind)}</span>
                </td>
                <td className="nowrap">{e.author?.name ?? 'System'}</td>
                <td className="audit-body">{e.body}</td>
              </tr>
            ))}
            {!loading && events.length === 0 && (
              <tr>
                <td colSpan={5} className="muted small">
                  No events match these filters.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {error && <p className="error">{error}</p>}
      {cursor && (
        <button className="btn-ghost load-more" onClick={() => load(cursor)} disabled={loading}>
          {loading ? 'Loading…' : 'Load more'}
        </button>
      )}
    </section>
  );
}
