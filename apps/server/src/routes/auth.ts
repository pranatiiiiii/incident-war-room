import bcrypt from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { teamMembers, teams, users } from '../db/schema.js';
import { asyncHandler, HttpError, parse } from '../lib/http.js';
import { slugify } from '../lib/slug.js';
import { requireAuth, signToken } from '../middleware/auth.js';

const registerSchema = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(8).max(200),
  teamName: z.string().trim().min(1).max(100).optional(),
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1),
});

export function authRouter(db: Db, jwtSecret: string) {
  const router = Router();

  router.post(
    '/register',
    asyncHandler(async (req, res) => {
      const input = parse(registerSchema, req.body);
      const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, input.email));
      if (existing) throw new HttpError(409, 'An account with this email already exists');

      const passwordHash = await bcrypt.hash(input.password, 10);
      const user = await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(users)
          .values({ name: input.name, email: input.email, passwordHash })
          .returning({ id: users.id, email: users.email, name: users.name });

        // Every new user gets a team so they can declare incidents right away.
        const teamName = input.teamName ?? `${input.name}'s team`;
        const [team] = await tx
          .insert(teams)
          .values({ name: teamName, slug: `${slugify(teamName)}-${created.id.slice(0, 6)}` })
          .returning();
        await tx.insert(teamMembers).values({ teamId: team.id, userId: created.id, role: 'owner' });
        return created;
      });

      res.status(201).json({ user, token: signToken(user, jwtSecret) });
    }),
  );

  router.post(
    '/login',
    asyncHandler(async (req, res) => {
      const input = parse(loginSchema, req.body);
      const [user] = await db.select().from(users).where(eq(users.email, input.email));
      // Same error either way so emails can't be enumerated.
      if (!user || !(await bcrypt.compare(input.password, user.passwordHash))) {
        throw new HttpError(401, 'Invalid email or password');
      }
      const publicUser = { id: user.id, email: user.email, name: user.name };
      res.json({ user: publicUser, token: signToken(publicUser, jwtSecret) });
    }),
  );

  router.get(
    '/me',
    requireAuth(jwtSecret),
    asyncHandler(async (req, res) => {
      const memberships = await db
        .select({ id: teams.id, name: teams.name, slug: teams.slug, role: teamMembers.role })
        .from(teamMembers)
        .innerJoin(teams, eq(teams.id, teamMembers.teamId))
        .where(eq(teamMembers.userId, req.user!.id));
      res.json({ user: req.user, teams: memberships });
    }),
  );

  return router;
}
