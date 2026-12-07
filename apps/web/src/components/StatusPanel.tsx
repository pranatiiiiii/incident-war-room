import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { STATUSES, type Incident, type Status, type StatusUpdate } from '../types';
import { timeAgo } from './Badges';

interface Props {
  incident: Incident;
  teamSlug: string | undefined;
  updates: StatusUpdate[];
  onIncident: (incident: Incident) => void;
  onUpdate: (update: StatusUpdate) => void;
}

// Starting points so responders don't write customer copy from scratch mid-incident
const TEMPLATES: Record<Status, string> = {
  investigating: 'We are investigating reports of issues and will share an update within 30 minutes.',
  identified: 'We have identified the cause and are working on a fix.',
  monitoring: 'A fix has been deployed. We are monitoring to make sure the issue is fully resolved.',
  resolved: 'This incident has been resolved. Thank you for your patience.',
};

export default function StatusPanel({ incident, teamSlug, updates, onIncident, onUpdate }: Props) {
  const [publicTitle, setPublicTitle] = useState(incident.publicTitle ?? '');
  const [status, setStatus] = useState<Status>(incident.status);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // Follow status changes made elsewhere (controls bar, other responders)
  useEffect(() => setStatus(incident.status), [incident.status]);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  }

  const publish = () =>
    run(async () => {
      const res = await api<{ incident: Incident }>(`/incidents/${incident.id}/publish`, {
        method: 'POST',
        body: publicTitle.trim() ? { publicTitle: publicTitle.trim() } : {},
      });
      onIncident(res.incident);
    });

  const unpublish = () =>
    run(async () => {
      const res = await api<{ incident: Incident }>(`/incidents/${incident.id}/unpublish`, { method: 'POST' });
      onIncident(res.incident);
    });

  const post = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      const res = await api<{ update: StatusUpdate; incident: Incident }>(`/incidents/${incident.id}/status-updates`, {
        method: 'POST',
        body: { message: message.trim(), status },
      });
      onUpdate(res.update);
      onIncident(res.incident);
      setMessage('');
    });
  };

  const statusUrl = teamSlug ? `/status/${teamSlug}` : null;

  return (
    <section className="card status-card" aria-label="Public status page">
      <div className="card-head">
        <h2>Status page</h2>
        {incident.isPublic ? (
          <span className="live-tag small">Visible to customers</span>
        ) : (
          <span className="muted small">Internal only</span>
        )}
      </div>

      {!incident.isPublic ? (
        <div className="publish-box">
          <p className="muted small">
            Customers can't see this incident. Publish it to post updates on your public status page. Internal notes,
            names and the timeline are never shown.
          </p>
          <label>
            Customer-facing title <span className="muted">(optional)</span>
            <input
              value={publicTitle}
              onChange={(e) => setPublicTitle(e.target.value)}
              placeholder={incident.title}
              maxLength={200}
            />
          </label>
          <button className="btn-primary" onClick={publish} disabled={busy}>
            Publish to status page
          </button>
        </div>
      ) : (
        <div className="status-grid">
          <form className="compose" onSubmit={post}>
            <p className="small">
              Shown as <strong>{incident.publicTitle ?? incident.title}</strong>
              {statusUrl && (
                <>
                  {' · '}
                  <a href={statusUrl} target="_blank" rel="noreferrer">
                    View page ↗
                  </a>
                </>
              )}
            </p>
            <div className="status-steps compose-status" role="radiogroup" aria-label="Status for this update">
              {STATUSES.map((s) => (
                <button
                  type="button"
                  key={s}
                  role="radio"
                  aria-checked={status === s}
                  className={`step ${status === s ? 'active' : ''}`}
                  onClick={() => setStatus(s)}
                >
                  {s}
                </button>
              ))}
            </div>
            <textarea
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              rows={3}
              maxLength={2000}
              placeholder="What customers should know right now…"
              aria-label="Customer update"
            />
            <div className="compose-actions">
              <button type="button" className="btn-ghost small" onClick={() => setMessage(TEMPLATES[status])}>
                Use template
              </button>
              <span className="spacer" />
              <button type="button" className="btn-ghost small" onClick={unpublish} disabled={busy}>
                Unpublish
              </button>
              <button className="btn-primary" disabled={busy || message.trim().length < 5}>
                {status !== incident.status ? `Post and mark ${status}` : 'Post update'}
              </button>
            </div>
          </form>

          <ol className="public-updates" aria-label="Posted updates">
            {updates.length === 0 && <li className="muted small">No customer updates posted yet.</li>}
            {[...updates].reverse().map((u) => (
              <li key={u.id}>
                <div className="small">
                  <strong className={`status-${u.status}`}>{u.status}</strong>{' '}
                  <span className="muted">· {timeAgo(u.createdAt)}</span>
                </div>
                <div>{u.message}</div>
              </li>
            ))}
          </ol>
        </div>
      )}
      {error && <p className="error">{error}</p>}
    </section>
  );
}
