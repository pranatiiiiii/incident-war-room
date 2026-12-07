import type { incidents, timelineEvents } from '../db/schema.js';

type Incident = typeof incidents.$inferSelect;
type Status = Incident['status'];
type NewEvent = typeof timelineEvents.$inferInsert;

/** Timeline event for a status change, or null if the status didn't change. */
export function statusChangeEvent(
  current: Incident,
  to: Status | undefined,
  base: { incidentId: string; authorId: string },
): NewEvent | null {
  if (!to || to === current.status) return null;
  const reopened = current.status === 'resolved';
  return {
    ...base,
    kind: 'status_changed',
    body: reopened ? `Incident reopened (now ${to})` : `Status changed from ${current.status} to ${to}`,
    data: { from: current.status, to, ...(reopened ? { reopened: true } : {}) },
  };
}

/** resolvedAt after a status change: set on first resolve, cleared on reopen. */
export function resolvedAtFor(current: Incident, to: Status | undefined): Date | null {
  if (to === undefined) return current.resolvedAt;
  if (to === 'resolved') return current.resolvedAt ?? new Date();
  return null;
}
