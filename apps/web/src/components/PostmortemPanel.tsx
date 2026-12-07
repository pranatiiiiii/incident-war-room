import { useCallback, useEffect, useState } from 'react';
import * as Y from 'yjs';
import { api } from '../api';
import { useYDeep } from '../collab';
import type { GroundedClaim, Incident, Member, Postmortem, PostmortemDraft } from '../types';
import CollabText from './CollabText';

interface Props {
  incident: Incident;
  doc: Y.Doc;
  ready: boolean;
  members: Member[];
  /** Latest postmortem pushed over the socket by someone else */
  live: Postmortem | null;
}

type Tab = 'sources' | 'edit';

export default function PostmortemPanel({ incident, doc, ready, members, live }: Props) {
  const [postmortem, setPostmortem] = useState<Postmortem | null>(null);
  const [model, setModel] = useState<{ name: string; usesAI: boolean } | null>(null);
  const [tab, setTab] = useState<Tab>('sources');
  const [generating, setGenerating] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const res = await api<{ postmortem: Postmortem | null; model: { name: string; usesAI: boolean } }>(
      `/incidents/${incident.id}/postmortem`,
    );
    setPostmortem(res.postmortem);
    setModel(res.model);
  }, [incident.id]);

  useEffect(() => {
    load().catch((err) => setError(err.message));
  }, [load]);

  useEffect(() => {
    if (live && live.incidentId === incident.id) setPostmortem(live);
  }, [live, incident.id]);

  async function generate(replace: boolean) {
    setGenerating(true);
    setConfirmReplace(false);
    setError('');
    try {
      const res = await api<{ postmortem: Postmortem }>(`/incidents/${incident.id}/postmortem/generate`, {
        method: 'POST',
        body: { replace },
      });
      setPostmortem(res.postmortem);
      setTab('sources');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not generate a draft');
    } finally {
      setGenerating(false);
    }
  }

  function download() {
    const text = doc.getText('postmortem').toString();
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `INC-${incident.ref}-postmortem.md`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const stats = postmortem?.stats;
  const resolved = incident.status === 'resolved';

  return (
    <section className="card postmortem-card" aria-label="Postmortem">
      <div className="card-head">
        <h2>Postmortem</h2>
        <div className="pm-actions">
          {postmortem && (
            <div className="tabs pm-tabs" role="tablist">
              <button role="tab" aria-selected={tab === 'sources'} className={tab === 'sources' ? 'tab active' : 'tab'} onClick={() => setTab('sources')}>
                Draft with sources
              </button>
              <button role="tab" aria-selected={tab === 'edit'} className={tab === 'edit' ? 'tab active' : 'tab'} onClick={() => setTab('edit')}>
                Edit together
              </button>
            </div>
          )}
          {postmortem ? (
            <button className="btn-ghost small" onClick={() => setConfirmReplace(true)} disabled={generating}>
              Regenerate
            </button>
          ) : (
            <button className="btn-primary" onClick={() => generate(false)} disabled={generating || !ready}>
              {generating ? 'Drafting…' : 'Generate draft'}
            </button>
          )}
        </div>
      </div>

      {model && !model.usesAI && (
        <p className="pm-note small">
          No AI model is configured, so drafts are assembled from the incident record. Set <code>ANTHROPIC_API_KEY</code> on the
          server for AI-written drafts.
        </p>
      )}

      {confirmReplace && (
        <div className="pm-confirm" role="alertdialog" aria-label="Replace draft">
          <span>This replaces the shared draft for everyone, including any edits. Continue?</span>
          <button className="btn-danger small" onClick={() => generate(true)}>
            Replace draft
          </button>
          <button className="btn-ghost small" onClick={() => setConfirmReplace(false)}>
            Cancel
          </button>
        </div>
      )}
      {generating && (
        <p className="muted small pm-progress" role="status">
          Reading the timeline, chat, checklist and notes…
        </p>
      )}
      {error && <p className="error">{error}</p>}

      {!postmortem && !generating && (
        <p className="muted small">
          {resolved
            ? 'Draft a postmortem from everything recorded in this room. Every statement will cite the event, message, task or note it is based on.'
            : 'Postmortems work best once the incident is resolved, but you can draft one at any time.'}
        </p>
      )}

      {postmortem?.draft && tab === 'sources' && (
        <>
          {stats && (
            <div className={`pm-stats ${stats.supported === stats.statements ? 'ok' : 'warn'}`}>
              <strong>
                {stats.supported} of {stats.statements}
              </strong>{' '}
              statements cite evidence
              {stats.supported < stats.statements && ' · statements marked "Needs source" must be checked before sharing'}
              <span className="muted"> · {postmortem.model === 'template' ? 'assembled from the record' : `drafted by ${postmortem.model}`}</span>
            </div>
          )}
          <DraftView draft={postmortem.draft} doc={doc} members={members} />
        </>
      )}

      {postmortem && tab === 'edit' && (
        <div className="pm-editor">
          <p className="muted small">
            Everyone in the room edits this together. Citations like [E3] point back to the evidence.
            <button className="btn-ghost small pm-download" onClick={download}>
              Download .md
            </button>
          </p>
          {ready && (
            <CollabText ytext={doc.getText('postmortem')} multiline className="notes-area pm-text" ariaLabel="Postmortem document" />
          )}
        </div>
      )}
    </section>
  );
}

function DraftView({ draft, doc, members }: { draft: PostmortemDraft; doc: Y.Doc; members: Member[] }) {
  const tasks = doc.getArray<Y.Map<unknown>>('tasks');
  useYDeep(tasks);
  const existing = new Set(
    tasks
      .toArray()
      .map((t) => (t instanceof Y.Map ? String(t.get('title') ?? '').trim().toLowerCase() : ''))
      .filter(Boolean),
  );

  function addToChecklist(title: string, owner: string | null) {
    const assignee = members.find((m) => m.name === owner)?.id ?? null;
    doc.transact(() => {
      const task = new Y.Map<unknown>();
      task.set('id', crypto.randomUUID());
      task.set('title', new Y.Text(title));
      task.set('done', false);
      task.set('assigneeId', assignee);
      tasks.push([task]);
    });
  }

  const section = (heading: string, claims: GroundedClaim[], empty: string) => (
    <div className="pm-section">
      <h3>{heading}</h3>
      {claims.length ? (
        <ul>
          {claims.map((c, i) => (
            <Claim key={i} claim={c} sources={draft.sources} />
          ))}
        </ul>
      ) : (
        <p className="muted small">{empty}</p>
      )}
    </div>
  );

  return (
    <div className="pm-draft">
      <h3 className="pm-title">{draft.title}</h3>
      <div className="pm-columns">
        <div>
          {section('Summary', draft.summary, 'No summary.')}
          {section('Impact', draft.impact, 'Not described in the record.')}
          {section('Root cause', draft.rootCause, 'Not established by the record. Decide this as a team.')}
          {section('Resolution', draft.resolution, 'Not described in the record.')}
          {section('What went well', draft.wentWell, 'Nothing noted.')}
          {section('What could be improved', draft.wentWrong, 'Nothing noted.')}
        </div>
        <div>
          <div className="pm-section">
            <h3>Timeline (UTC)</h3>
            {draft.timeline.length ? (
              <ol className="pm-timeline">
                {draft.timeline.map((t, i) => (
                  <li key={i}>
                    <time className="mono muted">{t.at ? t.at.slice(11, 16) : '--:--'}</time>
                    <span>
                      {t.text} <Cites claim={t} sources={draft.sources} />
                    </span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="muted small">No key events.</p>
            )}
          </div>
          <div className="pm-section">
            <h3>Action items</h3>
            {draft.actionItems.length ? (
              <ul className="pm-actions-list">
                {draft.actionItems.map((a, i) => {
                  const added = existing.has(a.text.trim().toLowerCase());
                  return (
                    <li key={i}>
                      <span>
                        {a.text}
                        {a.owner && <span className="muted"> · {a.owner}</span>} <Cites claim={a} sources={draft.sources} />
                      </span>
                      <button className="btn-ghost small" disabled={added} onClick={() => addToChecklist(a.text, a.owner)}>
                        {added ? 'On checklist' : 'Add to checklist'}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="muted small">No action items.</p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function Claim({ claim, sources }: { claim: GroundedClaim; sources: PostmortemDraft['sources'] }) {
  return (
    <li className={claim.unsupported ? 'pm-unsupported' : ''}>
      {claim.text} <Cites claim={claim} sources={sources} />
    </li>
  );
}

function Cites({ claim, sources }: { claim: GroundedClaim; sources: PostmortemDraft['sources'] }) {
  if (claim.unsupported) {
    return (
      <span className="needs-source" title={claim.invalidCites.length ? `Cited ${claim.invalidCites.join(', ')}, which do not exist` : 'No source cited'}>
        Needs source
      </span>
    );
  }
  return (
    <>
      {claim.cites.map((id) => {
        const s = sources[id];
        const tip = s
          ? `${s.at ? `${s.at.slice(0, 16).replace('T', ' ')} UTC · ` : ''}${s.author ? `${s.author} · ` : ''}${s.text}`
          : id;
        return (
          <span key={id} className={`cite cite-${s?.source ?? 'unknown'}`} title={tip} tabIndex={0}>
            {id}
          </span>
        );
      })}
    </>
  );
}
