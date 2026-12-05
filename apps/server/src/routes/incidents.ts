import { and, asc, desc, eq, ne } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { incidents, tasks, timelineEvents, users } from '../db/schema.js';
import { loadIncidentForUser, requireMembership } from '../lib/access.js';
import { asyncHandler, HttpError, parse } from '../lib/http.js';
import { noopBroadcaster, type Broadcaster } from '../realtime/broadcaster.js';

const severityEnum = z.enum(['sev1', 'sev2', 'sev3', 'sev4']);
const statusEnum = z.enum(['investigating', 'identified', 'monitoring', 'resolved']);

const declareSchema = z.object({
  title: z.string().trim().min(3).max(200),
  summary: z.string().trim().max(5000).default(''),
  severity: severityEnum,
});

const updateSchema = z
  .object({
    title: z.string().trim().min(3).max(200),
    summary: z.string().trim().max(5000),
    severity: severityEnum,
    status: statusEnum,
    commanderId: z.string().uuid().nullable(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Provide at least one field to update');

const noteSchema = z.object({ body: z.string().trim().min(1).max(5000) });

const listQuery = z.object({ status: z.enum(['open', 'resolved', 'all']).default('open') });

export function incidentsRouter(db: Db, broadcaster: Broadcaster = noopBroadcaster) {
  const router = Router();

  // List incidents for a team
  router.get(
    '/teams/:teamId/incidents',
    asyncHandler(async (req, res) => {
      const teamId = String(req.params.teamId);
      await requireMembership(db, teamId, req.user!.id);
      const { status } = parse(listQuery, req.query);
      const statusFilter =
        status === 'all'
          ? undefined
          : status === 'resolved'
            ? eq(incidents.status, 'resolved')
            : ne(incidents.status, 'resolved');
      const rows = await db
        .select()
        .from(incidents)
        .where(and(eq(incidents.teamId, teamId), statusFilter))
        .orderBy(desc(incidents.startedAt));
      res.json({ incidents: rows });
    }),
  );

  // Declare a new incident; the declarer becomes incident commander
  router.post(
    '/teams/:teamId/incidents',
    asyncHandler(async (req, res) => {
      const teamId = String(req.params.teamId);
      await requireMembership(db, teamId, req.user!.id);
      const input = parse(declareSchema, req.body);
      const userId = req.user!.id;

      const incident = await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(incidents)
          .values({ ...input, teamId, createdBy: userId, commanderId: userId })
          .returning();
        await tx.insert(timelineEvents).values({
          incidentId: created.id,
          authorId: userId,
          kind: 'declared',
          body: `Declared ${input.severity.toUpperCase()}: ${input.title}`,
          data: { severity: input.severity },
        });
        return created;
      });

      res.status(201).json({ incident });
    }),
  );

  // Incident detail with timeline and tasks
  router.get(
    '/incidents/:id',
    asyncHandler(async (req, res) => {
      const incident = await loadIncidentForUser(db, String(req.params.id), req.user!.id);
      const [events, taskRows] = await Promise.all([
        db
          .select({
            id: timelineEvents.id,
            kind: timelineEvents.kind,
            body: timelineEvents.body,
            data: timelineEvents.data,
            occurredAt: timelineEvents.occurredAt,
            author: { id: users.id, name: users.name },
          })
          .from(timelineEvents)
          .leftJoin(users, eq(users.id, timelineEvents.authorId))
          .where(eq(timelineEvents.incidentId, incident.id))
          .orderBy(asc(timelineEvents.seq)),
        db.select().from(tasks).where(eq(tasks.incidentId, incident.id)).orderBy(asc(tasks.position)),
      ]);
      res.json({ incident, events, tasks: taskRows });
    }),
  );

  // Update incident; every meaningful change is written to the timeline
  router.patch(
    '/incidents/:id',
    asyncHandler(async (req, res) => {
      const userId = req.user!.id;
      const current = await loadIncidentForUser(db, String(req.params.id), userId);
      const input = parse(updateSchema, req.body);

      if (input.commanderId) {
        await requireMembership(db, current.teamId, input.commanderId).catch(() => {
          throw new HttpError(400, 'Commander must be a member of the team');
        });
      }

      const events: (typeof timelineEvents.$inferInsert)[] = [];
      const base = { incidentId: current.id, authorId: userId };

      if (input.status && input.status !== current.status) {
        events.push({
          ...base,
          kind: 'status_changed',
          body: `Status changed from ${current.status} to ${input.status}`,
          data: { from: current.status, to: input.status },
        });
      }
      if (input.severity && input.severity !== current.severity) {
        events.push({
          ...base,
          kind: 'severity_changed',
          body: `Severity changed from ${current.severity.toUpperCase()} to ${input.severity.toUpperCase()}`,
          data: { from: current.severity, to: input.severity },
        });
      }
      if (input.commanderId !== undefined && input.commanderId !== current.commanderId) {
        events.push({
          ...base,
          kind: 'commander_changed',
          body: input.commanderId ? 'Incident commander reassigned' : 'Incident commander removed',
          data: { from: current.commanderId, to: input.commanderId },
        });
      }

      const resolvedAt =
        input.status === undefined
          ? current.resolvedAt
          : input.status === 'resolved'
            ? (current.resolvedAt ?? new Date())
            : null;

      const { incident, inserted } = await db.transaction(async (tx) => {
        const [updated] = await tx
          .update(incidents)
          .set({ ...input, resolvedAt, updatedAt: new Date() })
          .where(eq(incidents.id, current.id))
          .returning();
        const inserted = events.length ? await tx.insert(timelineEvents).values(events).returning() : [];
        return { incident: updated, inserted };
      });

      // Broadcast after commit so clients never see changes that rolled back.
      const author = { id: userId, name: req.user!.name };
      for (const ev of inserted) broadcaster.toIncident(incident.id, 'timeline:event', { ...ev, author });
      broadcaster.toIncident(incident.id, 'incident:updated', incident);

      res.json({ incident });
    }),
  );

  // Add a note to the timeline
  router.post(
    '/incidents/:id/events',
    asyncHandler(async (req, res) => {
      const incident = await loadIncidentForUser(db, String(req.params.id), req.user!.id);
      const { body } = parse(noteSchema, req.body);
      const [event] = await db
        .insert(timelineEvents)
        .values({ incidentId: incident.id, authorId: req.user!.id, kind: 'note', body })
        .returning();
      const payload = { ...event, author: { id: req.user!.id, name: req.user!.name } };
      broadcaster.toIncident(incident.id, 'timeline:event', payload);
      res.status(201).json({ event: payload });
    }),
  );

  return router;
}
