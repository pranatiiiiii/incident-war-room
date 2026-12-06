import { asc, eq, inArray } from 'drizzle-orm';
import * as Y from 'yjs';
import type { Db } from '../db/index.js';
import { incidentDocs, tasks, timelineEvents, users } from '../db/schema.js';
import type { Broadcaster } from './broadcaster.js';

/**
 * Document layout (shared with the web client):
 *   tasks: Y.Array<Y.Map>  each map: id (string), title (Y.Text), done (boolean), assigneeId (string | null)
 *   notes: Y.Text
 */
export interface ProjectedTask {
  id: string;
  title: string;
  done: boolean;
  assigneeId: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Read the checklist out of a doc, ignoring anything malformed a client may have written. */
export function projectTasks(doc: Y.Doc): ProjectedTask[] {
  const out: ProjectedTask[] = [];
  const seen = new Set<string>();
  for (const item of doc.getArray('tasks').toArray()) {
    if (!(item instanceof Y.Map)) continue;
    const id = item.get('id');
    if (typeof id !== 'string' || !UUID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const title = item.get('title');
    const assignee = item.get('assigneeId');
    out.push({
      id,
      title: (title instanceof Y.Text ? title.toString() : String(title ?? '')).trim().slice(0, 300),
      done: item.get('done') === true,
      assigneeId: typeof assignee === 'string' && UUID_RE.test(assignee) ? assignee : null,
    });
  }
  return out;
}

interface Entry {
  doc: Y.Doc;
  timer: NodeJS.Timeout | null;
  dirty: boolean;
  /** Who last touched each task, so projected timeline events have an author. */
  touchedBy: Map<string, string>;
}

const PERSIST_DELAY_MS = 1000;
export const MAX_UPDATE_BYTES = 256 * 1024;

export class DocStore {
  private entries = new Map<string, Promise<Entry>>();

  constructor(
    private db: Db,
    private broadcaster: Broadcaster,
    private persistDelayMs = PERSIST_DELAY_MS,
  ) {}

  /** Load (once) and return the live doc for an incident. */
  get(incidentId: string): Promise<Entry> {
    let entry = this.entries.get(incidentId);
    if (!entry) {
      entry = this.load(incidentId);
      this.entries.set(incidentId, entry);
      entry.catch(() => this.entries.delete(incidentId));
    }
    return entry;
  }

  private async load(incidentId: string): Promise<Entry> {
    const doc = new Y.Doc();
    const [row] = await this.db.select().from(incidentDocs).where(eq(incidentDocs.incidentId, incidentId));
    if (row) Y.applyUpdate(doc, row.state);

    const entry: Entry = { doc, timer: null, dirty: false, touchedBy: new Map() };

    // Track which user's update changed which task. The transaction origin is the user id.
    doc.getArray('tasks').observeDeep((events, tr) => {
      if (typeof tr.origin !== 'string') return;
      for (const ev of events) {
        let target: Y.AbstractType<unknown> | null = ev.target;
        while (target && !(target instanceof Y.Map && target.parent === doc.getArray('tasks'))) {
          target = target.parent as Y.AbstractType<unknown> | null;
        }
        if (target instanceof Y.Map) {
          const id = target.get('id');
          if (typeof id === 'string') entry.touchedBy.set(id, tr.origin);
        }
        // Newly inserted tasks show up as array changes
        if (ev.target === doc.getArray('tasks')) {
          for (const delta of ev.changes.added) {
            for (const item of delta.content.getContent()) {
              if (item instanceof Y.Map && typeof item.get('id') === 'string') entry.touchedBy.set(item.get('id'), tr.origin);
            }
          }
        }
      }
    });
    return entry;
  }

  /** Apply a client update. Throws if the update is malformed. */
  async applyUpdate(incidentId: string, update: Uint8Array, userId: string) {
    const entry = await this.get(incidentId);
    Y.applyUpdate(entry.doc, update, userId);
    entry.dirty = true;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      this.persist(incidentId).catch((err) => console.error('persist failed', err));
    }, this.persistDelayMs);
  }

  /** Write the doc to Postgres and sync the tasks projection + timeline. */
  async persist(incidentId: string) {
    const pending = this.entries.get(incidentId);
    if (!pending) return;
    const entry = await pending;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    if (!entry.dirty) return;
    entry.dirty = false;

    const state = Y.encodeStateAsUpdate(entry.doc);
    const next = projectTasks(entry.doc);
    const touchedBy = new Map(entry.touchedBy);
    entry.touchedBy.clear();

    const newEvents = await this.db.transaction(async (tx) => {
      await tx
        .insert(incidentDocs)
        .values({ incidentId, state })
        .onConflictDoUpdate({ target: incidentDocs.incidentId, set: { state, updatedAt: new Date() } });

      const previous = await tx.select().from(tasks).where(eq(tasks.incidentId, incidentId)).orderBy(asc(tasks.position));
      const prevById = new Map(previous.map((t) => [t.id, t]));

      // Assignees must be real users; drop anything else rather than failing the save.
      const assigneeIds = [...new Set(next.map((t) => t.assigneeId).filter((x): x is string => !!x))];
      const validAssignees = assigneeIds.length
        ? new Set(
            (await tx.select({ id: users.id }).from(users).where(inArray(users.id, assigneeIds))).map((u) => u.id),
          )
        : new Set<string>();

      await tx.delete(tasks).where(eq(tasks.incidentId, incidentId));
      if (next.length) {
        await tx.insert(tasks).values(
          next.map((t, position) => ({
            id: t.id,
            incidentId,
            title: t.title || 'Untitled task',
            done: t.done,
            assigneeId: t.assigneeId && validAssignees.has(t.assigneeId) ? t.assigneeId : null,
            position,
          })),
        );
      }

      // Only meaningful checklist changes go on the audit trail.
      const events: (typeof timelineEvents.$inferInsert)[] = [];
      for (const t of next) {
        const prev = prevById.get(t.id);
        const authorId = touchedBy.get(t.id) ?? null;
        if (!prev && t.title) {
          events.push({ incidentId, authorId, kind: 'task_added', body: `Task added: ${t.title}`, data: { taskId: t.id } });
        } else if (prev && !prev.done && t.done) {
          events.push({ incidentId, authorId, kind: 'task_completed', body: `Task completed: ${t.title}`, data: { taskId: t.id } });
        }
      }
      return events.length ? tx.insert(timelineEvents).values(events).returning() : [];
    });

    if (newEvents.length) {
      const authorIds = [...new Set(newEvents.map((e) => e.authorId).filter((x): x is string => !!x))];
      const names = authorIds.length
        ? new Map(
            (await this.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, authorIds))).map(
              (u) => [u.id, u.name],
            ),
          )
        : new Map<string, string>();
      for (const ev of newEvents) {
        const author = ev.authorId ? { id: ev.authorId, name: names.get(ev.authorId) ?? 'Unknown' } : null;
        this.broadcaster.toIncident(incidentId, 'timeline:event', { ...ev, author });
      }
    }
  }

  /** Persist and drop a doc from memory, e.g. when its room empties. */
  async unload(incidentId: string) {
    await this.persist(incidentId);
    const pending = this.entries.get(incidentId);
    if (!pending) return;
    const entry = await pending;
    if (!entry.dirty) {
      this.entries.delete(incidentId);
      entry.doc.destroy();
    }
  }

  async flushAll() {
    await Promise.all([...this.entries.keys()].map((id) => this.persist(id)));
  }

  isLoaded(incidentId: string) {
    return this.entries.has(incidentId);
  }
}
