import { relations } from 'drizzle-orm';
import {
  bigserial,
  customType,
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

export const teamRole = pgEnum('team_role', ['owner', 'admin', 'member']);
export const severity = pgEnum('severity', ['sev1', 'sev2', 'sev3', 'sev4']);
export const incidentStatus = pgEnum('incident_status', [
  'investigating',
  'identified',
  'monitoring',
  'resolved',
]);
export const eventKind = pgEnum('event_kind', [
  'declared',
  'status_changed',
  'severity_changed',
  'commander_changed',
  'note',
  'task_added',
  'task_completed',
  'chat_pinned',
  'published',
  'unpublished',
  'public_update',
  'postmortem_generated',
]);
export const postmortemStatus = pgEnum('postmortem_status', ['draft', 'published']);

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: varchar('email', { length: 255 }).notNull().unique(),
  name: varchar('name', { length: 100 }).notNull(),
  passwordHash: text('password_hash').notNull(),
  createdAt: createdAt(),
});

export const teams = pgTable('teams', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: varchar('name', { length: 100 }).notNull(),
  slug: varchar('slug', { length: 100 }).notNull().unique(),
  createdAt: createdAt(),
});

export const teamMembers = pgTable(
  'team_members',
  {
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: teamRole('role').notNull().default('member'),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.userId] })],
);

export const incidents = pgTable(
  'incidents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Human-friendly reference, shown as INC-42
    ref: serial('ref').notNull().unique(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    title: varchar('title', { length: 200 }).notNull(),
    summary: text('summary').notNull().default(''),
    severity: severity('severity').notNull(),
    status: incidentStatus('status').notNull().default('investigating'),
    commanderId: uuid('commander_id').references(() => users.id, { onDelete: 'set null' }),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    // Shown on the team's public status page when true
    isPublic: boolean('is_public').notNull().default(false),
    // Customer-facing title; internal titles often name systems customers don't know
    publicTitle: varchar('public_title', { length: 200 }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('incidents_team_status_idx').on(t.teamId, t.status)],
);

/**
 * Append-only event log. Every change to an incident is recorded here, and a
 * database trigger (see migrations) rejects UPDATE and DELETE so the timeline
 * can be trusted as an audit trail.
 */
export const timelineEvents = pgTable(
  'timeline_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Strict insertion order. Events written in one transaction share a
    // timestamp, so ordering by occurred_at alone is not deterministic.
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    incidentId: uuid('incident_id')
      .notNull()
      .references(() => incidents.id, { onDelete: 'cascade' }),
    authorId: uuid('author_id').references(() => users.id, { onDelete: 'set null' }),
    kind: eventKind('kind').notNull(),
    body: text('body').notNull().default(''),
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('timeline_incident_seq_idx').on(t.incidentId, t.seq)],
);

export const tasks = pgTable(
  'tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    incidentId: uuid('incident_id')
      .notNull()
      .references(() => incidents.id, { onDelete: 'cascade' }),
    title: varchar('title', { length: 300 }).notNull(),
    assigneeId: uuid('assignee_id').references(() => users.id, { onDelete: 'set null' }),
    done: boolean('done').notNull().default(false),
    position: integer('position').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [index('tasks_incident_idx').on(t.incidentId)],
);

export const chatMessages = pgTable(
  'chat_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    incidentId: uuid('incident_id')
      .notNull()
      .references(() => incidents.id, { onDelete: 'cascade' }),
    authorId: uuid('author_id').references(() => users.id, { onDelete: 'set null' }),
    body: text('body').notNull(),
    // Set when the message is promoted to the timeline
    pinnedEventId: uuid('pinned_event_id').references(() => timelineEvents.id),
    createdAt: createdAt(),
  },
  (t) => [index('chat_incident_seq_idx').on(t.incidentId, t.seq)],
);

/** Customer-facing updates for the public status page, separate from the internal timeline. */
export const statusUpdates = pgTable(
  'status_updates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    incidentId: uuid('incident_id')
      .notNull()
      .references(() => incidents.id, { onDelete: 'cascade' }),
    status: incidentStatus('status').notNull(),
    message: text('message').notNull(),
    authorId: uuid('author_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('status_updates_incident_idx').on(t.incidentId, t.createdAt)],
);

const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType: () => 'bytea',
  toDriver: (value) => Buffer.from(value),
  fromDriver: (value) => new Uint8Array(value),
});

/**
 * Yjs document holding the collaborative checklist and notes. Stored as one
 * merged update; the tasks table is a projection of it for querying.
 */
export const incidentDocs = pgTable('incident_docs', {
  incidentId: uuid('incident_id')
    .primaryKey()
    .references(() => incidents.id, { onDelete: 'cascade' }),
  state: bytea('state').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const postmortems = pgTable('postmortems', {
  id: uuid('id').primaryKey().defaultRandom(),
  incidentId: uuid('incident_id')
    .notNull()
    .unique()
    .references(() => incidents.id, { onDelete: 'cascade' }),
  // Markdown as first generated; the live, team-edited copy is in the incident's Yjs doc
  content: text('content').notNull(),
  status: postmortemStatus('status').notNull().default('draft'),
  // Structured draft with per-statement citations, used for the "with sources" view
  draft: jsonb('draft').$type<import('../ai/schema.js').GroundedDraft>(),
  stats: jsonb('stats').$type<import('../ai/schema.js').DraftStats>(),
  model: varchar('model', { length: 100 }),
  generatedBy: uuid('generated_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const incidentsRelations = relations(incidents, ({ one, many }) => ({
  team: one(teams, { fields: [incidents.teamId], references: [teams.id] }),
  commander: one(users, { fields: [incidents.commanderId], references: [users.id] }),
  events: many(timelineEvents),
  tasks: many(tasks),
}));

export const timelineEventsRelations = relations(timelineEvents, ({ one }) => ({
  incident: one(incidents, { fields: [timelineEvents.incidentId], references: [incidents.id] }),
  author: one(users, { fields: [timelineEvents.authorId], references: [users.id] }),
}));
