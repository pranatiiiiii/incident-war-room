import { and, desc, eq, lt, type SQL } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { eventKind, incidents, teamMembers, timelineEvents, users } from '../db/schema.js';
import { requireMembership } from '../lib/access.js';
import { asyncHandler, HttpError, parse } from '../lib/http.js';

const addMemberSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  role: z.enum(['admin', 'member']).default('member'),
});

const roleSchema = z.object({ role: z.enum(['owner', 'admin', 'member']) });

const auditQuery = z.object({
  kind: z.enum(eventKind.enumValues).optional(),
  incident: z.coerce.number().int().positive().optional(),
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  format: z.enum(['json', 'csv']).default('json'),
});

const CSV_MAX_ROWS = 5000;

/** Quote a CSV cell and defuse spreadsheet formula injection (=, +, -, @). */
export function csvCell(value: unknown) {
  let text = value == null ? '' : value instanceof Date ? value.toISOString() : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export function teamsRouter(db: Db) {
  const router = Router();

  router.get(
    '/:teamId/members',
    asyncHandler(async (req, res) => {
      const teamId = String(req.params.teamId);
      await requireMembership(db, teamId, req.user!.id);
      const members = await db
        .select({ id: users.id, name: users.name, email: users.email, role: teamMembers.role })
        .from(teamMembers)
        .innerJoin(users, eq(users.id, teamMembers.userId))
        .where(eq(teamMembers.teamId, teamId));
      res.json({ members });
    }),
  );

  router.post(
    '/:teamId/members',
    asyncHandler(async (req, res) => {
      const teamId = String(req.params.teamId);
      await requireMembership(db, teamId, req.user!.id, 'admin');
      const input = parse(addMemberSchema, req.body);
      const [user] = await db.select().from(users).where(eq(users.email, input.email));
      if (!user) throw new HttpError(404, 'No user with that email. Ask them to sign up first.');
      const inserted = await db
        .insert(teamMembers)
        .values({ teamId, userId: user.id, role: input.role })
        .onConflictDoNothing()
        .returning();
      if (inserted.length === 0) throw new HttpError(409, 'User is already a member');
      res.status(201).json({ member: { id: user.id, name: user.name, email: user.email, role: input.role } });
    }),
  );

  // Change a member's role. Admins manage members/admins; only owners touch owner roles.
  router.patch(
    '/:teamId/members/:userId',
    asyncHandler(async (req, res) => {
      const teamId = String(req.params.teamId);
      const targetId = String(req.params.userId);
      const actor = await requireMembership(db, teamId, req.user!.id, 'admin');
      const { role } = parse(roleSchema, req.body);
      const target = await requireMembership(db, teamId, targetId).catch(() => {
        throw new HttpError(404, 'Member not found');
      });
      if ((role === 'owner' || target.role === 'owner') && actor.role !== 'owner') {
        throw new HttpError(403, 'Only owners can change owner roles');
      }
      if (target.role === 'owner' && role !== 'owner') await assertNotLastOwner(teamId);
      const [updated] = await db
        .update(teamMembers)
        .set({ role })
        .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, targetId)))
        .returning();
      res.json({ member: { id: targetId, role: updated.role } });
    }),
  );

  // Remove a member, or leave the team yourself
  router.delete(
    '/:teamId/members/:userId',
    asyncHandler(async (req, res) => {
      const teamId = String(req.params.teamId);
      const targetId = String(req.params.userId);
      const leaving = targetId === req.user!.id;
      const actor = await requireMembership(db, teamId, req.user!.id, leaving ? 'member' : 'admin');
      const target = leaving
        ? actor
        : await requireMembership(db, teamId, targetId).catch(() => {
            throw new HttpError(404, 'Member not found');
          });
      if (!leaving && target.role === 'owner' && actor.role !== 'owner') {
        throw new HttpError(403, 'Only owners can remove owners');
      }
      if (target.role === 'owner') await assertNotLastOwner(teamId);
      await db.delete(teamMembers).where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, targetId)));
      res.status(204).end();
    }),
  );

  // Team-wide audit log across all incidents (admins and owners)
  router.get(
    '/:teamId/audit',
    asyncHandler(async (req, res) => {
      const teamId = String(req.params.teamId);
      await requireMembership(db, teamId, req.user!.id, 'admin');
      const q = parse(auditQuery, req.query);
      const csv = q.format === 'csv';

      const filters: SQL[] = [eq(incidents.teamId, teamId)];
      if (q.kind) filters.push(eq(timelineEvents.kind, q.kind));
      if (q.incident) filters.push(eq(incidents.ref, q.incident));
      if (q.before && !csv) filters.push(lt(timelineEvents.seq, q.before));

      const limit = csv ? CSV_MAX_ROWS : q.limit;
      const rows = await db
        .select({
          seq: timelineEvents.seq,
          id: timelineEvents.id,
          kind: timelineEvents.kind,
          body: timelineEvents.body,
          occurredAt: timelineEvents.occurredAt,
          incident: { id: incidents.id, ref: incidents.ref, title: incidents.title },
          author: { id: users.id, name: users.name, email: users.email },
        })
        .from(timelineEvents)
        .innerJoin(incidents, eq(incidents.id, timelineEvents.incidentId))
        .leftJoin(users, eq(users.id, timelineEvents.authorId))
        .where(and(...filters))
        .orderBy(desc(timelineEvents.seq))
        .limit(limit + 1);

      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit).map((r) => ({ ...r, author: r.author?.id ? r.author : null }));

      if (csv) {
        const header = ['time', 'incident', 'incident_title', 'event', 'actor', 'actor_email', 'details'];
        const lines = page.map((r) =>
          [r.occurredAt, `INC-${r.incident.ref}`, r.incident.title, r.kind, r.author?.name ?? 'System', r.author?.email ?? '', r.body]
            .map(csvCell)
            .join(','),
        );
        res.set('Content-Type', 'text/csv; charset=utf-8');
        res.set('Content-Disposition', `attachment; filename="audit-log-${new Date().toISOString().slice(0, 10)}.csv"`);
        return res.send([header.join(','), ...lines].join('\r\n'));
      }
      res.json({ events: page, nextCursor: hasMore ? page[page.length - 1].seq : null });
    }),
  );

  async function assertNotLastOwner(teamId: string) {
    const owners = await db
      .select({ userId: teamMembers.userId })
      .from(teamMembers)
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.role, 'owner')));
    if (owners.length <= 1) throw new HttpError(400, 'A team needs at least one owner');
  }

  return router;
}
