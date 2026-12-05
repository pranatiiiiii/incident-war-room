import type { PresenceUser } from './broadcaster.js';

/**
 * Tracks who is in each incident room. A user can have several tabs open, so
 * we count sockets per user and only drop them when the last one leaves.
 */
export class PresenceTracker {
  private rooms = new Map<string, Map<string, { user: PresenceUser; sockets: Set<string> }>>();

  join(incidentId: string, user: PresenceUser, socketId: string) {
    let room = this.rooms.get(incidentId);
    if (!room) this.rooms.set(incidentId, (room = new Map()));
    const entry = room.get(user.id) ?? { user, sockets: new Set<string>() };
    entry.sockets.add(socketId);
    room.set(user.id, entry);
  }

  /** Returns true if the user's presence actually changed. */
  leave(incidentId: string, userId: string, socketId: string) {
    const room = this.rooms.get(incidentId);
    const entry = room?.get(userId);
    if (!room || !entry) return false;
    entry.sockets.delete(socketId);
    if (entry.sockets.size > 0) return false;
    room.delete(userId);
    if (room.size === 0) this.rooms.delete(incidentId);
    return true;
  }

  list(incidentId: string): PresenceUser[] {
    return [...(this.rooms.get(incidentId)?.values() ?? [])]
      .map((e) => e.user)
      .sort((a, b) => a.name.localeCompare(b.name));
  }
}
