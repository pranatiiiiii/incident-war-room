import type * as Y from 'yjs';
import CollabText from './CollabText';

export default function NotesPanel({ doc, ready }: { doc: Y.Doc; ready: boolean }) {
  return (
    <section className="card notes-card" aria-label="Shared notes">
      <div className="card-head">
        <h2>Notes</h2>
        <span className="muted small">Everyone can edit at once</span>
      </div>
      {ready ? (
        <CollabText
          ytext={doc.getText('notes')}
          multiline
          className="notes-area"
          ariaLabel="Shared incident notes"
          placeholder="Hypotheses, findings, links to dashboards…"
        />
      ) : (
        <p className="muted small">Loading notes…</p>
      )}
    </section>
  );
}
