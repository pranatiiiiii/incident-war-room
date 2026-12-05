import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { incidents, teamMembers } from '../db/schema.js';
import { HttpError } from './http.js';

type Role = 'owner' | 'admin' | 'member';
const rank: Record<Role, number> = { member: 0, admin: 1, owner: 2 };

/** Throws 404 (not 403) for non-members so team ids can't be probed. */
export async function requireMembership(db: Db, teamId: string, userId: string, minRole: Role = 'member') {
  const [membership] = await db
    .select()
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
  if (!membership) throw new HttpError(404, 'Team not found');
  if (rank[membership.role] < rank[minRole]) throw new HttpError(403, `Requires ${minRole} role`);
  return membership;
}

export async function loadIncidentForUser(db: Db, incidentId: string, userId: string) {
  const [incident] = await db.select().from(incidents).where(eq(incidents.id, incidentId));
  if (!incident) throw new HttpError(404, 'Incident not found');
  await requireMembership(db, incident.teamId, userId).catch(() => {
    throw new HttpError(404, 'Incident not found');
  });
  return incident;
}
