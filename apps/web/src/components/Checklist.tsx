import { useState, type FormEvent } from 'react';
import * as Y from 'yjs';
import { useYDeep } from '../collab';
import type { Member } from '../types';
import CollabText from './CollabText';

interface Props {
  doc: Y.Doc;
  members: Member[];
  ready: boolean;
}

type TaskMap = Y.Map<unknown>;

export default function Checklist({ doc, members, ready }: Props) {
  const tasks = doc.getArray<TaskMap>('tasks');
  useYDeep(tasks);
  const [draft, setDraft] = useState('');

  const items = tasks.toArray().filter((t) => t instanceof Y.Map && typeof t.get('id') === 'string');
  const doneCount = items.filter((t) => t.get('done') === true).length;

  function add(e: FormEvent) {
    e.preventDefault();
    const title = draft.trim();
    if (!title) return;
    doc.transact(() => {
      const task = new Y.Map<unknown>();
      task.set('id', crypto.randomUUID());
      task.set('title', new Y.Text(title));
      task.set('done', false);
      task.set('assigneeId', null);
      tasks.push([task]);
    });
    setDraft('');
  }

  function remove(task: TaskMap) {
    // Find by identity at delete time; indexes may have shifted from remote edits
    const index = tasks.toArray().indexOf(task);
    if (index !== -1) tasks.delete(index, 1);
  }

  return (
    <section className="card checklist-card" aria-label="Checklist">
      <div className="card-head">
        <h2>Checklist</h2>
        {items.length > 0 && (
          <span className="muted small">
            {doneCount}/{items.length} done
          </span>
        )}
      </div>
      {items.length > 0 && (
        <div className="progress" aria-hidden="true">
          <div style={{ width: `${(doneCount / items.length) * 100}%` }} />
        </div>
      )}

      <ul className="tasks">
        {!ready && <li className="muted small">Loading checklist…</li>}
        {ready && items.length === 0 && <li className="muted small task-empty">No tasks yet. Add the first action item.</li>}
        {items.map((task) => {
          const id = task.get('id') as string;
          const title = task.get('title');
          const done = task.get('done') === true;
          const assigneeId = (task.get('assigneeId') as string | null) ?? '';
          return (
            <li key={id} className={`task ${done ? 'done' : ''}`}>
              <input
                type="checkbox"
                className="task-check"
                checked={done}
                onChange={(e) => task.set('done', e.target.checked)}
                aria-label="Mark task done"
              />
              {title instanceof Y.Text ? (
                <CollabText ytext={title} className="task-title" ariaLabel="Task title" maxLength={300} />
              ) : (
                <span className="task-title">{String(title ?? '')}</span>
              )}
              <select
                className="task-assignee"
                value={assigneeId}
                onChange={(e) => task.set('assigneeId', e.target.value || null)}
                aria-label="Assignee"
              >
                <option value="">Unassigned</option>
                {members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
              <button className="task-delete" onClick={() => remove(task)} aria-label="Delete task" title="Delete task">
                ×
              </button>
            </li>
          );
        })}
      </ul>

      <form className="note-form" onSubmit={add}>
        <input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Add a task…" aria-label="New task" maxLength={300} />
        <button className="btn-primary" disabled={!draft.trim()}>
          Add
        </button>
      </form>
    </section>
  );
}
