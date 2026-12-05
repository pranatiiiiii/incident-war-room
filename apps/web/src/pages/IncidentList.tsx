import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';
import { duration, SeverityBadge, StatusBadge, timeAgo } from '../components/Badges';
import { SEVERITIES, type Incident, type Severity } from '../types';

type Filter = 'open' | 'resolved' | 'all';

export default function IncidentList() {
  const { teams } = useAuth();
  const team = teams[0];
  const navigate = useNavigate();
  const [filter, setFilter] = useState<Filter>('open');
  const [incidents, setIncidents] = useState<Incident[] | null>(null);
  const [error, setError] = useState('');
  const [declaring, setDeclaring] = useState(false);

  const load = useCallback(async () => {
    if (!team) return;
    try {
      const res = await api<{ incidents: Incident[] }>(`/teams/${team.id}/incidents?status=${filter}`);
      setIncidents(res.incidents);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load incidents');
    }
  }, [team, filter]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div>
      <div className="page-head">
        <div>
          <h1>Incidents</h1>
          <p className="muted">{team?.name}</p>
        </div>
        <button className="btn-danger" onClick={() => setDeclaring(true)}>
          Declare incident
        </button>
      </div>

      <div className="tabs" role="tablist">
        {(['open', 'resolved', 'all'] as Filter[]).map((f) => (
          <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? 'tab active' : 'tab'} onClick={() => setFilter(f)}>
            {f[0].toUpperCase() + f.slice(1)}
          </button>
        ))}
      </div>

      {error && <p className="error">{error}</p>}
      {incidents === null ? (
        <p className="muted">Loading…</p>
      ) : incidents.length === 0 ? (
        <div className="empty card">
          <p>{filter === 'open' ? 'No open incidents. All systems calm.' : 'Nothing here yet.'}</p>
        </div>
      ) : (
        <ul className="incident-list">
          {incidents.map((i) => (
            <li key={i.id}>
              <Link to={`/incidents/${i.id}`} className="card incident-row">
                <SeverityBadge severity={i.severity} />
                <div className="incident-main">
                  <div className="incident-title">
                    <span className="muted mono">INC-{i.ref}</span> {i.title}
                  </div>
                  <div className="muted small">
                    Started {timeAgo(i.startedAt)} · {i.resolvedAt ? 'lasted' : 'open for'} {duration(i.startedAt, i.resolvedAt)}
                  </div>
                </div>
                <StatusBadge status={i.status} />
              </Link>
            </li>
          ))}
        </ul>
      )}

      {declaring && team && (
        <DeclareDialog
          teamId={team.id}
          onClose={() => setDeclaring(false)}
          onCreated={(incident) => navigate(`/incidents/${incident.id}`)}
        />
      )}
    </div>
  );
}

function DeclareDialog({
  teamId,
  onClose,
  onCreated,
}: {
  teamId: string;
  onClose: () => void;
  onCreated: (i: Incident) => void;
}) {
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [severity, setSeverity] = useState<Severity>('sev2');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await api<{ incident: Incident }>(`/teams/${teamId}/incidents`, {
        method: 'POST',
        body: { title, summary, severity },
      });
      onCreated(res.incident);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to declare incident');
      setBusy(false);
    }
  }

  return (
    <div className="overlay" onClick={onClose}>
      <form className="card dialog" onClick={(e) => e.stopPropagation()} onSubmit={onSubmit}>
        <h2>Declare an incident</h2>
        <label>
          What's broken?
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Payments API returning 500s" required minLength={3} autoFocus />
        </label>
        <label>
          Severity
          <div className="sev-picker">
            {SEVERITIES.map((s) => (
              <button type="button" key={s} className={`sev-option sev-${s} ${severity === s ? 'selected' : ''}`} onClick={() => setSeverity(s)}>
                {s.toUpperCase()}
              </button>
            ))}
          </div>
        </label>
        <label>
          Summary <span className="muted">(optional)</span>
          <textarea value={summary} onChange={(e) => setSummary(e.target.value)} rows={3} placeholder="Who is affected and what you know so far" />
        </label>
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-danger" disabled={busy}>
            {busy ? 'Declaring…' : 'Declare and open room'}
          </button>
        </div>
      </form>
    </div>
  );
}
