import { and, asc, desc, eq, gt, inArray, ne, or } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { incidents, statusUpdates, teams, timelineEvents } from '../db/schema.js';
import { loadIncidentForUser } from '../lib/access.js';
import { asyncHandler, HttpError, parse } from '../lib/http.js';
import { resolvedAtFor, statusChangeEvent } from '../lib/status.js';
import { noopBroadcaster, type Broadcaster } from '../realtime/broadcaster.js';

const statusEnum = z.enum(['investigating', 'identified', 'monitoring', 'resolved']);
const publishSchema = z.object({ publicTitle: z.string().trim().min(3).max(200).optional() });
const updateSchema = z.object({
  message: z.string().trim().min(5).max(2000),
  status: statusEnum.optional(),
});

/** How long resolved incidents stay visible on the public page. */
const RECENT_DAYS = 14;

type Severity = (typeof incidents.$inferSelect)['severity'];
const IMPACT: Record<Severity, 'major_outage' | 'partial_outage' | 'degraded'> = {
  sev1: 'major_outage',
  sev2: 'partial_outage',
  sev3: 'degraded',
  sev4: 'degraded',
};
const IMPACT_RANK = { operational: 0, degraded: 1, partial_outage: 2, major_outage: 3 } as const;

/** Endpoints responders use to manage what customers see. */
export function statusRouter(db: Db, broadcaster: Broadcaster = noopBroadcaster) {
  const router = Router();

  async function logAndBroadcast(
    incidentId: string,
    author: { id: string; name: string },
    events: (typeof timelineEvents.$inferInsert)[],
    incident: typeof incidents.$inferSelect,
  ) {
    const inserted = events.length ? await db.insert(timelineEvents).values(events).returning() : [];
    for (const ev of inserted) broadcaster.toIncident(incidentId, 'timeline:event', { ...ev, author });
    broadcaster.toIncident(incidentId, 'incident:updated', incident);
  }

  router.post(
    '/incidents/:id/publish',
    asyncHandler(async (req, res) => {
      const current = await loadIncidentForUser(db, String(req.params.id), req.user!.id);
      const { publicTitle } = parse(publishSchema, req.body ?? {});
      const [incident] = await db
        .update(incidents)
        .set({ isPublic: true, publicTitle: publicTitle ?? current.publicTitle, updatedAt: new Date() })
        .where(eq(incidents.id, current.id))
        .returning();
      const changed = !current.isPublic;
      await logAndBroadcast(
        incident.id,
        { id: req.user!.id, name: req.user!.name },
        changed
          ? [
              {
                incidentId: incident.id,
                authorId: req.user!.id,
                kind: 'published',
                body: `Published to status page as "${incident.publicTitle ?? incident.title}"`,
              },
            ]
          : [],
        incident,
      );
      res.json({ incident });
    }),
  );

  router.post(
    '/incidents/:id/unpublish',
    asyncHandler(async (req, res) => {
      const current = await loadIncidentForUser(db, String(req.params.id), req.user!.id);
      const [incident] = await db
        .update(incidents)
        .set({ isPublic: false, updatedAt: new Date() })
        .where(eq(incidents.id, current.id))
        .returning();
      await logAndBroadcast(
        incident.id,
        { id: req.user!.id, name: req.user!.name },
        current.isPublic
          ? [{ incidentId: incident.id, authorId: req.user!.id, kind: 'unpublished', body: 'Removed from status page' }]
          : [],
        incident,
      );
      res.json({ incident });
    }),
  );

  router.get(
    '/incidents/:id/status-updates',
    asyncHandler(async (req, res) => {
      const incident = await loadIncidentForUser(db, String(req.params.id), req.user!.id);
      const updates = await db
        .select()
        .from(statusUpdates)
        .where(eq(statusUpdates.incidentId, incident.id))
        .orderBy(asc(statusUpdates.createdAt));
      res.json({ updates });
    }),
  );

  // Post a customer-facing update; optionally moves the incident to a new status
  router.post(
    '/incidents/:id/status-updates',
    asyncHandler(async (req, res) => {
      const userId = req.user!.id;
      const current = await loadIncidentForUser(db, String(req.params.id), userId);
      if (!current.isPublic) throw new HttpError(400, 'Publish the incident to the status page first');
      const input = parse(updateSchema, req.body);
      const status = input.status ?? current.status;
      const base = { incidentId: current.id, authorId: userId };

      const result = await db.transaction(async (tx) => {
        const events: (typeof timelineEvents.$inferInsert)[] = [];
        const statusEvent = statusChangeEvent(current, status, base);
        if (statusEvent) events.push(statusEvent);
        events.push({ ...base, kind: 'public_update', body: `Customer update (${status}): ${input.message}` });

        const [incident] = await tx
          .update(incidents)
          .set({ status, resolvedAt: resolvedAtFor(current, status), updatedAt: new Date() })
          .where(eq(incidents.id, current.id))
          .returning();
        const [update] = await tx
          .insert(statusUpdates)
          .values({ incidentId: current.id, status, message: input.message, authorId: userId })
          .returning();
        const inserted = await tx.insert(timelineEvents).values(events).returning();
        return { incident, update, inserted };
      });

      const author = { id: userId, name: req.user!.name };
      for (const ev of result.inserted) broadcaster.toIncident(current.id, 'timeline:event', { ...ev, author });
      broadcaster.toIncident(current.id, 'incident:updated', result.incident);
      broadcaster.toIncident(current.id, 'status:update', result.update);
      res.status(201).json({ update: result.update, incident: result.incident });
    }),
  );

  return router;
}

/**
 * Unauthenticated status page data. Everything here is safe to show the world:
 * no internal titles (unless no public title was set), summaries, names or ids.
 */
export function publicRouter(db: Db) {
  const router = Router();

  router.get(
    '/status/:slug',
    asyncHandler(async (req, res) => {
      const [team] = await db.select().from(teams).where(eq(teams.slug, String(req.params.slug)));
      if (!team) throw new HttpError(404, 'Status page not found');

      const since = new Date(Date.now() - RECENT_DAYS * 24 * 60 * 60 * 1000);
      const rows = await db
        .select()
        .from(incidents)
        .where(
          and(
            eq(incidents.teamId, team.id),
            eq(incidents.isPublic, true),
            or(ne(incidents.status, 'resolved'), gt(incidents.resolvedAt, since)),
          ),
        )
        .orderBy(desc(incidents.startedAt));

      const updates = rows.length
        ? await db
            .select()
            .from(statusUpdates)
            .where(inArray(statusUpdates.incidentId, rows.map((r) => r.id)))
            .orderBy(desc(statusUpdates.createdAt))
        : [];

      const toPublic = (i: (typeof rows)[number]) => ({
        ref: `INC-${i.ref}`,
        title: i.publicTitle ?? i.title,
        status: i.status,
        impact: IMPACT[i.severity],
        startedAt: i.startedAt,
        resolvedAt: i.resolvedAt,
        updates: updates
          .filter((u) => u.incidentId === i.id)
          .map((u) => ({ status: u.status, message: u.message, createdAt: u.createdAt })),
      });

      const active = rows.filter((r) => r.status !== 'resolved').map(toPublic);
      const recent = rows.filter((r) => r.status === 'resolved').map(toPublic);
      const overall = active.reduce<keyof typeof IMPACT_RANK>(
        (worst, i) => (IMPACT_RANK[i.impact] > IMPACT_RANK[worst] ? i.impact : worst),
        'operational',
      );

      // Status pages get hammered during outages: let a CDN/shared cache absorb it
      // (s-maxage), but make browsers revalidate so a reload never shows stale status.
      res.set('Cache-Control', 'public, max-age=0, s-maxage=15');
      res.json({ team: { name: team.name }, overall, active, recent, generatedAt: new Date() });
    }),
  );

  return router;
}
