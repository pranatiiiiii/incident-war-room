import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';
import { Avatar } from '../components/Avatar';
import { duration, SeverityBadge, StatusBadge } from '../components/Badges';
import ChatPanel from '../components/ChatPanel';
import Checklist from '../components/Checklist';
import NotesPanel from '../components/NotesPanel';
import PostmortemPanel from '../components/PostmortemPanel';
import StatusPanel from '../components/StatusPanel';
import { useIncidentDoc } from '../collab';
import { upsertById, useIncidentRoom } from '../realtime';
import {
  SEVERITIES,
  STATUSES,
  type ChatMessage,
  type Incident,
  type Member,
  type Postmortem,
  type Severity,
  type Status,
  type StatusUpdate,
  type TimelineEvent,
} from '../types';

export default function IncidentRoom() {
  const { id } = useParams();
  const { user, teams, setCurrentTeamId } = useAuth();
  const [incident, setIncident] = useState<Incident | null>(null);
  const [events, setEvents] = useState<TimelineEvent[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [statusUpdates, setStatusUpdates] = useState<StatusUpdate[]>([]);
  const [livePostmortem, setLivePostmortem] = useState<Postmortem | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [, tick] = useState(0);
  const timelineRef = useRef<HTMLOListElement>(null);

  const load = useCallback(async () => {
    try {
      const [detail, chat, status] = await Promise.all([
        api<{ incident: Incident; events: TimelineEvent[] }>(`/incidents/${id}`),
        api<{ messages: ChatMessage[] }>(`/incidents/${id}/messages`),
        api<{ updates: StatusUpdate[] }>(`/incidents/${id}/status-updates`),
      ]);
      setStatusUpdates(status.updates);
      setIncident(detail.incident);
      setCurrentTeamId(detail.incident.teamId);
      setEvents(detail.events);
      setMessages(chat.messages);
      const m = await api<{ members: Member[] }>(`/teams/${detail.incident.teamId}/members`);
      setMembers(m.members);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load incident');
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  // Keep the "open for" clock moving
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30000);
    return () => clearInterval(t);
  }, []);

  const room = useIncidentRoom(id, {
    // The REST response and the broadcast both deliver our own events, so dedupe by id.
    onEvent: (e) => setEvents((list) => upsertById(list, e)),
    onIncident: (i) => setIncident(i),
    onChat: (m) => setMessages((list) => upsertById(list, m)),
    onStatusUpdate: (u) => setStatusUpdates((list) => upsertById(list, u)),
    onPostmortem: setLivePostmortem,
    onResync: load,
  });

  const shared = useIncidentDoc(id, room.socket, room.joinCount, room.state === 'live');

  useEffect(() => {
    const el = timelineRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [events.length]);

  async function update(patch: Partial<{ status: Status; severity: Severity; commanderId: string | null }>) {
    setError('');
    try {
      const res = await api<{ incident: Incident }>(`/incidents/${id}`, { method: 'PATCH', body: patch });
      setIncident(res.incident);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed');
    }
  }

  async function addNote(e: FormEvent) {
    e.preventDefault();
    if (!note.trim()) return;
    try {
      const res = await api<{ event: TimelineEvent }>(`/incidents/${id}/events`, { method: 'POST', body: { body: note } });
      setEvents((list) => upsertById(list, res.event));
      setNote('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add note');
    }
  }

  async function sendChat(body: string) {
    const message = await room.sendChat(body);
    setMessages((list) => upsertById(list, message));
  }

  async function pin(message: ChatMessage) {
    const res = await api<{ event: TimelineEvent; message: ChatMessage }>(
      `/incidents/${id}/messages/${message.id}/pin`,
      { method: 'POST' },
    );
    setEvents((list) => upsertById(list, res.event));
    setMessages((list) => upsertById(list, res.message));
  }

  if (error && !incident) return <p className="error">{error}</p>;
  if (!incident) return <p className="muted">Loading…</p>;

  return (
    <div className="room">
      <Link to="/" className="muted small back">
        ← All incidents
      </Link>

      <div className="room-head">
        <div className="room-title">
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
        <div className={`presence ${room.state === 'live' ? '' : 'stale'}`} aria-label="People in this room">
          <span className={`conn conn-${room.state}`}>
            <span className="conn-dot" aria-hidden="true" />
            {room.state === 'live' ? 'Live' : room.state === 'connecting' ? 'Connecting…' : 'Reconnecting…'}
          </span>
          <div className="presence-stack">
            {room.presence.map((p) => (
              <Avatar key={p.id} name={p.name} title={p.id === user?.id ? `${p.name} (you)` : p.name} />
            ))}
          </div>
          <span className="muted small">{room.presence.length} here</span>
        </div>
      </div>

      {error && <p className="error">{error}</p>}
      {room.state === 'reconnecting' && shared.synced && (
        <div className="offline-banner" role="status">
          {shared.pendingOffline
            ? 'You are offline. Your checklist and notes edits are kept here and will merge when you reconnect.'
            : 'You are offline. You can keep editing the checklist and notes; changes will merge when you reconnect.'}
        </div>
      )}

      <div className="card controls-bar">
        <div className="control">
          <h2>Status</h2>
          <div className="status-steps">
            {STATUSES.map((s) => (
              <button key={s} className={`step ${incident.status === s ? 'active' : ''}`} onClick={() => update({ status: s })} disabled={incident.status === s}>
                {s}
              </button>
            ))}
          </div>
        </div>
        <div className="control">
          <h2>Severity</h2>
          <div className="sev-picker">
            {SEVERITIES.map((s) => (
              <button key={s} className={`sev-option sev-${s} ${incident.severity === s ? 'selected' : ''}`} onClick={() => update({ severity: s })} disabled={incident.severity === s}>
                {s.toUpperCase()}
              </button>
            ))}
          </div>
        </div>
        <div className="control">
          <h2>Commander</h2>
          <select value={incident.commanderId ?? ''} onChange={(e) => update({ commanderId: e.target.value || null })} aria-label="Incident commander">
            <option value="">Unassigned</option>
            {members.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="room-grid">
        <section className="card timeline-card">
          <h2>Timeline</h2>
          <ol className="timeline" ref={timelineRef}>
            {events.map((ev) => (
              <li key={ev.id} className={`event event-${ev.kind}`}>
                <time className="mono muted small">
                  {new Date(ev.occurredAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </time>
                <div>
                  {ev.kind === 'chat_pinned' && <div className="pinned-label small">Pinned from chat</div>}
                  <div>{ev.body}</div>
                  <div className="muted small">
                    {ev.kind === 'chat_pinned' && ev.data?.originalAuthor
                      ? `${ev.data.originalAuthor.name} · pinned by ${ev.author?.name ?? 'System'}`
                      : (ev.author?.name ?? 'System')}
                  </div>
                </div>
              </li>
            ))}
          </ol>
          <form className="note-form" onSubmit={addNote}>
            <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add an update to the timeline…" aria-label="Timeline update" />
            <button className="btn-primary" disabled={!note.trim()}>
              Post
            </button>
          </form>
        </section>

        <ChatPanel
          messages={messages}
          currentUserId={user?.id}
          disabled={room.state !== 'live'}
          onSend={sendChat}
          onPin={pin}
        />
      </div>

      <div className="room-grid collab-grid">
        <Checklist doc={shared.doc} members={members} ready={shared.synced} />
        <NotesPanel doc={shared.doc} ready={shared.synced} />
      </div>

      <StatusPanel
        incident={incident}
        teamSlug={teams.find((t) => t.id === incident.teamId)?.slug}
        updates={statusUpdates}
        onIncident={setIncident}
        onUpdate={(u) => setStatusUpdates((list) => upsertById(list, u))}
      />

      <PostmortemPanel incident={incident} doc={shared.doc} ready={shared.synced} members={members} live={livePostmortem} />
    </div>
  );
}
