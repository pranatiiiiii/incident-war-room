import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';

type Impact = 'operational' | 'degraded' | 'partial_outage' | 'major_outage';

interface PublicIncident {
  ref: string;
  title: string;
  status: string;
  impact: Exclude<Impact, 'operational'>;
  startedAt: string;
  resolvedAt: string | null;
  updates: { status: string; message: string; createdAt: string }[];
}

interface StatusData {
  team: { name: string };
  overall: Impact;
  active: PublicIncident[];
  recent: PublicIncident[];
  generatedAt: string;
}

const OVERALL_TEXT: Record<Impact, string> = {
  operational: 'All systems operational',
  degraded: 'Some systems are degraded',
  partial_outage: 'Partial outage',
  major_outage: 'Major outage',
};

const IMPACT_LABEL: Record<PublicIncident['impact'], string> = {
  degraded: 'Degraded performance',
  partial_outage: 'Partial outage',
  major_outage: 'Major outage',
};

const REFRESH_MS = 30000;

const fmt = (iso: string) =>
  new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export default function StatusPage() {
  const { slug } = useParams();
  const [data, setData] = useState<StatusData | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/public/status/${encodeURIComponent(slug ?? '')}`);
      if (res.status === 404) throw new Error('This status page does not exist.');
      if (!res.ok) throw new Error('Status is temporarily unavailable. Please try again shortly.');
      setData(await res.json());
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load status');
    }
  }, [slug]);

  useEffect(() => {
    load();
    // Refresh while the tab is visible; catch up immediately when it becomes visible again
    const timer = setInterval(() => document.visibilityState === 'visible' && load(), REFRESH_MS);
    const onVisible = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  useEffect(() => {
    if (data) document.title = `${data.team.name} status`;
  }, [data]);

  return (
    <div className="status-page">
      <div className="sp-wrap">
        {error && !data && <p className="sp-error">{error}</p>}
        {!data && !error && <p className="sp-muted">Loading status…</p>}
        {data && (
          <>
            <header className="sp-header">
              <h1>{data.team.name}</h1>
              <span className="sp-muted">Status</span>
            </header>

            <div className={`sp-banner sp-${data.overall}`} role="status">
              <span className="sp-dot" aria-hidden="true" />
              {OVERALL_TEXT[data.overall]}
            </div>
            {error && <p className="sp-error small">{error} Showing the last known status.</p>}

            {data.active.length > 0 && (
              <section>
                <h2>Ongoing incidents</h2>
                {data.active.map((i) => (
                  <IncidentCard key={i.ref} incident={i} />
                ))}
              </section>
            )}

            <section>
              <h2>Past incidents</h2>
              {data.recent.length === 0 ? (
                <p className="sp-muted">No incidents in the last 14 days.</p>
              ) : (
                data.recent.map((i) => <IncidentCard key={i.ref} incident={i} />)
              )}
            </section>

            <footer className="sp-muted small">
              Updated {fmt(data.generatedAt)} · refreshes automatically
            </footer>
          </>
        )}
      </div>
    </div>
  );
}

function IncidentCard({ incident }: { incident: PublicIncident }) {
  const resolved = incident.status === 'resolved';
  return (
    <article className={`sp-incident ${resolved ? '' : `sp-border-${incident.impact}`}`}>
      <div className="sp-incident-head">
        <h3>{incident.title}</h3>
        {!resolved && <span className={`sp-pill sp-${incident.impact}`}>{IMPACT_LABEL[incident.impact]}</span>}
      </div>
      <ol className="sp-updates">
        {incident.updates.map((u, idx) => (
          <li key={idx}>
            <strong className="sp-status">{u.status}</strong> — {u.message}
            <div className="sp-muted small">{fmt(u.createdAt)}</div>
          </li>
        ))}
        {incident.updates.length === 0 && <li className="sp-muted">We're aware of this issue and investigating.</li>}
      </ol>
      <div className="sp-muted small">
        {incident.ref} · Started {fmt(incident.startedAt)}
        {incident.resolvedAt && ` · Resolved ${fmt(incident.resolvedAt)}`}
      </div>
    </article>
  );
}
