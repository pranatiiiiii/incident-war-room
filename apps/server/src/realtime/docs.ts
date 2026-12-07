import { asc, eq, inArray, sql } from 'drizzle-orm';
import * as Y from 'yjs';
import type { Db } from '../db/index.js';
import { incidentDocs, tasks, timelineEvents, users } from '../db/schema.js';
import type { Broadcaster } from './broadcaster.js';
import { LocalCluster, type Cluster, type DocMessage } from './cluster.js';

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
  /** Who created / completed / last touched each task, so timeline events get the right author. */
  addedBy: Map<string, string>;
  doneBy: Map<string, string>;
  touchedBy: Map<string, string>;
  /** When the first unsaved change arrived; caps how long saving can be deferred. */
  dirtySince: number | null;
}

const PERSIST_DELAY_MS = 1000;
/** Continuous typing keeps resetting the debounce, so force a save at least this often. */
const PERSIST_MAX_WAIT_MS = 5000;
export const MAX_UPDATE_BYTES = 256 * 1024;

export class DocStore {
  private entries = new Map<string, Promise<Entry>>();

  constructor(
    private db: Db,
    private broadcaster: Broadcaster,
    private persistDelayMs = PERSIST_DELAY_MS,
    private persistMaxWaitMs = PERSIST_MAX_WAIT_MS,
    private cluster: Cluster = new LocalCluster(),
  ) {
    cluster.onMessage((m) => {
      this.onClusterMessage(m).catch((err) => console.error('cluster message failed', err));
    });
  }

  /** Edits and state from other API instances. */
  private async onClusterMessage(m: DocMessage) {
    const pending = this.entries.get(m.incidentId);
    if (!pending) return; // we don't hold this doc; it will load from Postgres when needed
    const entry = await pending;
    if (m.type === 'request') {
      // A peer just loaded this doc: send everything we have, including unsaved edits
      await this.cluster.publish({ type: 'state', incidentId: m.incidentId, update: Y.encodeStateAsUpdate(entry.doc) });
      return;
    }
    const before = Y.encodeStateVector(entry.doc);
    // Apply with the author's id as origin so checklist events stay attributed
    Y.applyUpdate(entry.doc, m.update, m.type === 'update' ? m.userId : 'peer');
    const diff = Y.encodeStateAsUpdate(entry.doc, before);
    if (diff.byteLength <= 2) return;
    // Regular updates already reached clients via the Socket.io adapter; a state
    // reply may hold edits our clients never saw, so forward the new part.
    if (m.type === 'state') this.broadcaster.toIncident(m.incidentId, 'doc:update', m.incidentId, diff);
    this.markDirty(m.incidentId, entry);
  }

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

    const entry: Entry = {
      doc,
      timer: null,
      dirty: false,
      addedBy: new Map(),
      doneBy: new Map(),
      touchedBy: new Map(),
      dirtySince: null,
    };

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
          if (typeof id === 'string') {
            entry.touchedBy.set(id, tr.origin);
            if (ev.target === target && ev.keys.has('done') && target.get('done') === true) entry.doneBy.set(id, tr.origin);
          }
        }
        // Newly inserted tasks show up as array changes
        if (ev.target === doc.getArray('tasks')) {
          for (const delta of ev.changes.added) {
            for (const item of delta.content.getContent()) {
              if (item instanceof Y.Map && typeof item.get('id') === 'string') {
                entry.addedBy.set(item.get('id'), tr.origin);
                if (item.get('done') === true) entry.doneBy.set(item.get('id'), tr.origin);
              }
            }
          }
        }
      }
    });
    // Other instances may hold edits they haven't saved yet; ask for them.
    void this.cluster.publish({ type: 'request', incidentId }).catch(() => {});
    return entry;
  }

  /** Apply a client update. Throws if the update is malformed. */
  async applyUpdate(incidentId: string, update: Uint8Array, userId: string) {
    const entry = await this.get(incidentId);
    Y.applyUpdate(entry.doc, update, userId);
    this.markDirty(incidentId, entry);
    await this.cluster.publish({ type: 'update', incidentId, userId, update });
  }

  /**
   * Change the doc from the server (e.g. inserting a generated postmortem) on behalf
   * of a user, and push the change to everyone in the room like any other edit.
   */
  async serverEdit(incidentId: string, userId: string, edit: (doc: Y.Doc) => void) {
    const entry = await this.get(incidentId);
    const before = Y.encodeStateVector(entry.doc);
    entry.doc.transact(() => edit(entry.doc), userId);
    const update = Y.encodeStateAsUpdate(entry.doc, before);
    if (update.byteLength > 2) {
      this.broadcaster.toIncident(incidentId, 'doc:update', incidentId, update);
      this.markDirty(incidentId, entry);
      await this.cluster.publish({ type: 'update', incidentId, userId, update });
    }
  }

  private markDirty(incidentId: string, entry: Entry) {
    entry.dirty = true;
    const now = Date.now();
    entry.dirtySince ??= now;
    if (entry.timer) clearTimeout(entry.timer);
    const delay = Math.max(0, Math.min(this.persistDelayMs, entry.dirtySince + this.persistMaxWaitMs - now));
    entry.timer = setTimeout(() => {
      this.persist(incidentId).catch((err) => console.error('persist failed', err));
    }, delay);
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
    entry.dirtySince = null;

    const addedBy = new Map(entry.addedBy);
    const doneBy = new Map(entry.doneBy);
    const touchedBy = new Map(entry.touchedBy);
    entry.addedBy.clear();
    entry.doneBy.clear();
    entry.touchedBy.clear();

    const newEvents = await this.db.transaction(async (tx) => {
      // Serialise saves of this incident across every API instance. Without this,
      // two instances could interleave and log the same checklist change twice.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${incidentId}))`);

      // Merge whatever is stored (possibly saved by another instance) before writing,
      // so a save can never overwrite edits it hadn't seen.
      const [stored] = await tx.select().from(incidentDocs).where(eq(incidentDocs.incidentId, incidentId));
      if (stored) {
        const before = Y.encodeStateVector(entry.doc);
        Y.applyUpdate(entry.doc, stored.state, 'db');
        const diff = Y.encodeStateAsUpdate(entry.doc, before);
        if (diff.byteLength > 2) this.broadcaster.toIncident(incidentId, 'doc:update', incidentId, diff);
      }
      const state = Y.encodeStateAsUpdate(entry.doc);
      const next = projectTasks(entry.doc);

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
        const fallback = touchedBy.get(t.id) ?? null;
        if (!prev) {
          const authorId = addedBy.get(t.id) ?? fallback;
          events.push({ incidentId, authorId, kind: 'task_added', body: `Task added: ${t.title || 'Untitled task'}`, data: { taskId: t.id } });
        }
        // A task can be created and ticked off within one save window; log both.
        if (t.done && (!prev || !prev.done)) {
          const authorId = doneBy.get(t.id) ?? fallback;
          events.push({ incidentId, authorId, kind: 'task_completed', body: `Task completed: ${t.title || 'Untitled task'}`, data: { taskId: t.id } });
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
