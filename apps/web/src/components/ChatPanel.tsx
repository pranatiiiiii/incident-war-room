import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ChatMessage } from '../types';
import { Avatar } from './Avatar';

interface Props {
  messages: ChatMessage[];
  currentUserId: string | undefined;
  disabled: boolean;
  onSend: (body: string) => Promise<void>;
  onPin: (message: ChatMessage) => Promise<void>;
}

export default function ChatPanel({ messages, currentUserId, disabled, onSend, onPin }: Props) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const listRef = useRef<HTMLOListElement>(null);

  // Stick to the bottom as new messages arrive
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const body = draft.trim();
    if (!body) return;
    setSending(true);
    setError('');
    try {
      await onSend(body);
      setDraft('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send');
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="card chat-card" aria-label="Incident chat">
      <h2>Chat</h2>
      <ol className="chat-list" ref={listRef}>
        {messages.length === 0 && <li className="muted small chat-empty">No messages yet. Coordinate here.</li>}
        {messages.map((m) => {
          const mine = m.author?.id === currentUserId;
          return (
            <li key={m.id} className={`chat-msg ${mine ? 'mine' : ''}`}>
              <Avatar name={m.author?.name ?? '?'} size="sm" />
              <div className="chat-bubble-wrap">
                <div className="chat-meta small">
                  <strong>{mine ? 'You' : (m.author?.name ?? 'Unknown')}</strong>
                  <span className="muted">
                    {new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </div>
                <div className="chat-bubble">{m.body}</div>
                {m.pinnedEventId ? (
                  <span className="pinned-tag small">On timeline</span>
                ) : (
                  <button className="pin-btn small" onClick={() => onPin(m).catch((err) => setError(err.message))}>
                    Pin to timeline
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {error && <p className="error">{error}</p>}
      <form className="note-form" onSubmit={submit}>
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={disabled ? 'Reconnecting…' : 'Message the room…'}
          aria-label="Chat message"
          maxLength={2000}
          disabled={disabled}
        />
        <button className="btn-primary" disabled={disabled || sending || !draft.trim()}>
          Send
        </button>
      </form>
    </section>
  );
}
