import { asc, desc, eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { chatMessages, incidents, tasks, teamMembers, timelineEvents, users } from '../db/schema.js';

/**
 * Everything the postmortem may draw on, each item with a short id the model
 * must cite. Short ids (E3, C12) are far less error-prone for a model than uuids,
 * and they let us verify every claim against something that really happened.
 */
export interface EvidenceItem {
  id: string; // I1, E3, C2, T1, N4
  source: 'incident' | 'event' | 'chat' | 'task' | 'note';
  at: Date | null;
  author: string | null;
  kind?: string;
  text: string;
}

export interface Evidence {
  incident: typeof incidents.$inferSelect;
  items: EvidenceItem[];
  byId: Map<string, EvidenceItem>;
  memberNames: string[];
}

const MAX_EVENTS = 400;
const MAX_CHAT = 150;
const MAX_NOTE_CHARS = 8000;
const MAX_ITEM_CHARS = 500;

const clip = (text: string) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_ITEM_CHARS ? `${flat.slice(0, MAX_ITEM_CHARS)}…` : flat;
};

/** "less than a minute", "1 minute", "42 minutes", "2 h 5 min" */
export function formatDuration(from: Date, to: Date) {
  const mins = Math.max(0, Math.round((to.getTime() - from.getTime()) / 60000));
  if (mins < 1) return 'less than a minute';
  if (mins === 1) return '1 minute';
  if (mins < 60) return `${mins} minutes`;
  return `${Math.floor(mins / 60)} h ${mins % 60} min`;
}

export async function buildEvidence(db: Db, incidentId: string, notesText: string): Promise<Evidence> {
  const [incident] = await db.select().from(incidents).where(eq(incidents.id, incidentId));
  if (!incident) throw new Error('Incident not found');

  const [events, chat, taskRows, members] = await Promise.all([
    db
      .select({ e: timelineEvents, author: users.name })
      .from(timelineEvents)
      .leftJoin(users, eq(users.id, timelineEvents.authorId))
      .where(eq(timelineEvents.incidentId, incidentId))
      .orderBy(desc(timelineEvents.seq))
      .limit(MAX_EVENTS),
    db
      .select({ m: chatMessages, author: users.name })
      .from(chatMessages)
      .leftJoin(users, eq(users.id, chatMessages.authorId))
      .where(eq(chatMessages.incidentId, incidentId))
      .orderBy(desc(chatMessages.seq))
      .limit(MAX_CHAT),
    db
      .select({ t: tasks, assignee: users.name })
      .from(tasks)
      .leftJoin(users, eq(users.id, tasks.assigneeId))
      .where(eq(tasks.incidentId, incidentId))
      .orderBy(asc(tasks.position)),
    db
      .select({ name: users.name })
      .from(teamMembers)
      .innerJoin(users, eq(users.id, teamMembers.userId))
      .where(eq(teamMembers.teamId, incident.teamId)),
  ]);

  const items: EvidenceItem[] = [];
  const end = incident.resolvedAt ?? new Date();
  items.push({
    id: 'I1',
    source: 'incident',
    at: incident.startedAt,
    author: null,
    text: clip(
      `Incident INC-${incident.ref} "${incident.title}". Severity ${incident.severity.toUpperCase()}. ` +
        `Status ${incident.status}. Started ${incident.startedAt.toISOString()}` +
        (incident.resolvedAt
          ? `, resolved ${incident.resolvedAt.toISOString()} (lasted ${formatDuration(incident.startedAt, end)}).`
          : `, still open after ${formatDuration(incident.startedAt, end)}.`) +
        (incident.summary ? ` Summary: ${incident.summary}` : ''),
    ),
  });

  events.reverse().forEach(({ e, author }, i) => {
    // A pinned chat message was said by its original author, not by whoever pinned it
    const original = e.kind === 'chat_pinned' ? (e.data as { originalAuthor?: { name?: string } | null }).originalAuthor?.name : undefined;
    const text = original && author && original !== author ? `${e.body} (pinned by ${author})` : e.body;
    items.push({ id: `E${i + 1}`, source: 'event', at: e.occurredAt, author: original ?? author, kind: e.kind, text: clip(text) });
  });
  chat.reverse().forEach(({ m, author }, i) =>
    items.push({ id: `C${i + 1}`, source: 'chat', at: m.createdAt, author, text: clip(m.body) }),
  );
  taskRows.forEach(({ t, assignee }, i) =>
    items.push({
      id: `T${i + 1}`,
      source: 'task',
      at: null,
      author: assignee,
      text: clip(`${t.done ? '[done]' : '[open]'} ${t.title}${assignee ? ` (assigned to ${assignee})` : ''}`),
    }),
  );
  notesText
    .slice(0, MAX_NOTE_CHARS)
    .split(/\n\s*\n|\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .slice(0, 40)
    .forEach((p, i) => items.push({ id: `N${i + 1}`, source: 'note', at: null, author: null, text: clip(p) }));

  return {
    incident,
    items,
    byId: new Map(items.map((it) => [it.id, it])),
    memberNames: members.map((m) => m.name),
  };
}

/** Render evidence as the data block of the prompt. */
export function renderEvidence(evidence: Evidence) {
  return evidence.items
    .map((it) => {
      const when = it.at ? `${it.at.toISOString().slice(0, 16).replace('T', ' ')} UTC · ` : '';
      const who = it.author ? `${it.author} · ` : '';
      const kind = it.kind ? `${it.kind}: ` : '';
      return `[${it.id}] ${when}${who}${kind}${it.text}`;
    })
    .join('\n');
}
