import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';
import { duration, SeverityBadge, StatusBadge } from '../components/Badges';
import { SEVERITIES, STATUSES, type Incident, type Member, type Severity, type Status, type TimelineEvent } from '../types';

export default function IncidentRoom() {
  const { id } = useParams();
  const { teams } = useAuth();
  const [incident, setIncident] = useState<Incident | null>(null);
  const [events, setEvents] = useState<TimelineEvent[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const timelineEnd = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const res = await api<{ incident: Incident; events: TimelineEvent[] }>(`/incidents/${id}`);
      setIncident(res.incident);
      setEvents(res.events);
      const m = await api<{ members: Member[] }>(`/teams/${res.incident.teamId}/members`);
      setMembers(m.members);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load incident');
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    timelineEnd.current?.scrollIntoView({ block: 'nearest' });
  }, [events.length]);

  async function update(patch: Partial<{ status: Status; severity: Severity; commanderId: string | null }>) {
    setError('');
    try {
      await api(`/incidents/${id}`, { method: 'PATCH', body: patch });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed');
    }
  }

  async function addNote(e: FormEvent) {
    e.preventDefault();
    if (!note.trim()) return;
    try {
      const res = await api<{ event: TimelineEvent }>(`/incidents/${id}/events`, { method: 'POST', body: { body: note } });
      setEvents((ev) => [...ev, res.event]);
      setNote('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add note');
    }
  }

  if (error && !incident) return <p className="error">{error}</p>;
  if (!incident) return <p className="muted">Loading…</p>;

  const commander = members.find((m) => m.id === incident.commanderId);

  return (
    <div className="room">
      <Link to="/" className="muted small back">
        ← All incidents
      </Link>
      <div className="room-head">
        <div>
          <div className="room-meta">
            <span className="mono muted">INC-{incident.ref}</span>
            <SeverityBadge severity={incident.severity} />
            <StatusBadge status={incident.status} />
            <span className="muted small">
              {incident.resolvedAt ? 'Lasted' : 'Open for'} {duration(incident.startedAt, incident.resolvedAt)}
            </span>
          </div>
          <h1>{incident.title}</h1>
          {incident.summary && <p className="muted">{incident.summary}</p>}
        </div>
      </div>

      {error && <p className="error">{error}</p>}

      <div className="room-grid">
        <section className="card timeline-card">
          <h2>Timeline</h2>
          <ol className="timeline">
            {events.map((ev) => (
              <li key={ev.id} className={`event event-${ev.kind}`}>
                <time className="mono muted small">
                  {new Date(ev.occurredAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </time>
                <div>
                  <div>{ev.body}</div>
                  <div className="muted small">{ev.author?.name ?? 'System'}</div>
                </div>
              </li>
            ))}
          </ol>
          <div ref={timelineEnd} />
          <form className="note-form" onSubmit={addNote}>
            <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add an update to the timeline…" aria-label="Timeline update" />
            <button className="btn-primary" disabled={!note.trim()}>
              Post
            </button>
          </form>
        </section>

        <aside className="card controls">
          <h2>Status</h2>
          <div className="status-steps">
            {STATUSES.map((s) => (
              <button key={s} className={`step ${incident.status === s ? 'active' : ''}`} onClick={() => update({ status: s })} disabled={incident.status === s}>
                {s}
              </button>
            ))}
          </div>

          <h2>Severity</h2>
          <div className="sev-picker">
            {SEVERITIES.map((s) => (
              <button key={s} className={`sev-option sev-${s} ${incident.severity === s ? 'selected' : ''}`} onClick={() => update({ severity: s })} disabled={incident.severity === s}>
                {s.toUpperCase()}
              </button>
            ))}
          </div>

          <h2>Commander</h2>
          <select value={incident.commanderId ?? ''} onChange={(e) => update({ commanderId: e.target.value || null })} aria-label="Incident commander">
            <option value="">Unassigned</option>
            {members.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
          {commander && <p className="muted small">{commander.email}</p>}

          <h2>Team</h2>
          <p className="muted small">{teams.find((t) => t.id === incident.teamId)?.name}</p>
          <ul className="members">
            {members.map((m) => (
              <li key={m.id}>
                <span className="avatar small-avatar">{m.name[0]?.toUpperCase()}</span> {m.name}
              </li>
            ))}
          </ul>
        </aside>
      </div>
    </div>
  );
}
