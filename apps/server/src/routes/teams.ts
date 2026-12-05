import { eq } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { teamMembers, users } from '../db/schema.js';
import { requireMembership } from '../lib/access.js';
import { asyncHandler, HttpError, parse } from '../lib/http.js';

const addMemberSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  role: z.enum(['admin', 'member']).default('member'),
});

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

  return router;
}
