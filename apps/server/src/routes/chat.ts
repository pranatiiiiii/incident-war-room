import { and, desc, eq, isNull } from 'drizzle-orm';
import { Router } from 'express';
import type { Db } from '../db/index.js';
import { chatMessages, timelineEvents, users } from '../db/schema.js';
import { loadIncidentForUser } from '../lib/access.js';
import { asyncHandler, HttpError } from '../lib/http.js';
import { noopBroadcaster, type Broadcaster } from '../realtime/broadcaster.js';
import { toMessage } from '../realtime/chat.js';

export function chatRouter(db: Db, broadcaster: Broadcaster = noopBroadcaster) {
  const router = Router();

  // Most recent 200 messages, oldest first
  router.get(
    '/incidents/:id/messages',
    asyncHandler(async (req, res) => {
      const incident = await loadIncidentForUser(db, String(req.params.id), req.user!.id);
      const rows = await db
        .select({ message: chatMessages, author: { id: users.id, name: users.name } })
        .from(chatMessages)
        .leftJoin(users, eq(users.id, chatMessages.authorId))
        .where(eq(chatMessages.incidentId, incident.id))
        .orderBy(desc(chatMessages.seq))
        .limit(200);
      res.json({ messages: rows.reverse().map((r) => toMessage(r.message, r.author?.id ? r.author : null)) });
    }),
  );

  // Promote a chat message to the timeline so it isn't lost in the scrollback
  router.post(
    '/incidents/:id/messages/:messageId/pin',
    asyncHandler(async (req, res) => {
      const incident = await loadIncidentForUser(db, String(req.params.id), req.user!.id);
      const messageId = String(req.params.messageId);

      const [found] = await db
        .select({ message: chatMessages, author: { id: users.id, name: users.name } })
        .from(chatMessages)
        .leftJoin(users, eq(users.id, chatMessages.authorId))
        .where(and(eq(chatMessages.id, messageId), eq(chatMessages.incidentId, incident.id)));
      if (!found) throw new HttpError(404, 'Message not found');
      if (found.message.pinnedEventId) throw new HttpError(409, 'Message is already pinned');

      const originalAuthor = found.author?.id ? found.author : null;
      const result = await db.transaction(async (tx) => {
        const [event] = await tx
          .insert(timelineEvents)
          .values({
            incidentId: incident.id,
            authorId: req.user!.id,
            kind: 'chat_pinned',
            body: found.message.body,
            data: { messageId, originalAuthor },
          })
          .returning();
        // Guard against two people pinning the same message at once
        const [updated] = await tx
          .update(chatMessages)
          .set({ pinnedEventId: event.id })
          .where(and(eq(chatMessages.id, messageId), isNull(chatMessages.pinnedEventId)))
          .returning();
        if (!updated) throw new HttpError(409, 'Message is already pinned');
        return { event, updated };
      });

      const event = { ...result.event, author: { id: req.user!.id, name: req.user!.name } };
      const message = toMessage(result.updated, originalAuthor);
      broadcaster.toIncident(incident.id, 'timeline:event', event);
      broadcaster.toIncident(incident.id, 'chat:message', message);
      res.status(201).json({ event, message });
    }),
  );

  return router;
}
