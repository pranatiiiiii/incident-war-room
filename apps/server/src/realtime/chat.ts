import { z } from 'zod';
import type { Db } from '../db/index.js';
import { chatMessages } from '../db/schema.js';
import type { attachRealtime } from './socket.js';

const sendSchema = z.object({
  incidentId: z.string().uuid(),
  body: z.string().trim().min(1).max(2000),
});

// Simple per-socket rate limit so one client can't flood a room.
const WINDOW_MS = 5000;
const MAX_PER_WINDOW = 10;

export function registerChat(realtime: ReturnType<typeof attachRealtime>, db: Db) {
  realtime.addHandler((socket, ctx) => {
    let windowStart = Date.now();
    let count = 0;

    socket.on('chat:send', async (payload, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      const parsed = sendSchema.safeParse(payload);
      if (!parsed.success) return reply({ ok: false, error: 'Message must be 1-2000 characters' });
      const { incidentId, body } = parsed.data;

      // Membership was checked when the socket joined the room.
      if (!ctx.joined(incidentId)) return reply({ ok: false, error: 'Join the incident first' });

      const now = Date.now();
      if (now - windowStart > WINDOW_MS) {
        windowStart = now;
        count = 0;
      }
      if (++count > MAX_PER_WINDOW) return reply({ ok: false, error: 'Slow down a little' });

      const { user } = socket.data;
      try {
        const [row] = await db.insert(chatMessages).values({ incidentId, authorId: user.id, body }).returning();
        const message = toMessage(row, { id: user.id, name: user.name });
        realtime.broadcaster.toIncident(incidentId, 'chat:message', message);
        reply({ ok: true, data: message });
      } catch (err) {
        console.error(err);
        reply({ ok: false, error: 'Could not send message' });
      }
    });
  });
}

export function toMessage(
  row: typeof chatMessages.$inferSelect,
  author: { id: string; name: string } | null,
) {
  return {
    id: row.id,
    incidentId: row.incidentId,
    body: row.body,
    pinnedEventId: row.pinnedEventId,
    createdAt: row.createdAt,
    author,
  };
}
