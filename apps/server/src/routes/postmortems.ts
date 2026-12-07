import { eq } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { buildEvidence } from '../ai/evidence.js';
import type { DraftModel } from '../ai/models.js';
import { generateDraft, renderMarkdown } from '../ai/postmortem.js';
import type { Db } from '../db/index.js';
import { postmortems, timelineEvents } from '../db/schema.js';
import { loadIncidentForUser } from '../lib/access.js';
import { asyncHandler, HttpError, parse } from '../lib/http.js';
import { noopBroadcaster, type Broadcaster } from '../realtime/broadcaster.js';
import type { Cluster } from '../realtime/cluster.js';
import { LocalCluster } from '../realtime/cluster.js';
import type { DocStore } from '../realtime/docs.js';

const generateSchema = z.object({ replace: z.boolean().default(false) });

/** Text key in the incident's Yjs doc holding the team-edited postmortem. */
export const POSTMORTEM_TEXT = 'postmortem';

const LOCK_TTL_MS = 3 * 60 * 1000;

export function postmortemsRouter(
  db: Db,
  docs: DocStore,
  model: DraftModel,
  broadcaster: Broadcaster = noopBroadcaster,
  cluster: Cluster = new LocalCluster(),
) {
  const router = Router();

  router.get(
    '/incidents/:id/postmortem',
    asyncHandler(async (req, res) => {
      const incident = await loadIncidentForUser(db, String(req.params.id), req.user!.id);
      const [postmortem] = await db.select().from(postmortems).where(eq(postmortems.incidentId, incident.id));
      res.json({ postmortem: postmortem ?? null, model: { name: model.name, usesAI: model.usesAI } });
    }),
  );

  router.post(
    '/incidents/:id/postmortem/generate',
    asyncHandler(async (req, res) => {
      const user = req.user!;
      const incident = await loadIncidentForUser(db, String(req.params.id), user.id);
      const { replace } = parse(generateSchema, req.body ?? {});

      const { doc } = await docs.get(incident.id);
      if (!replace && doc.getText(POSTMORTEM_TEXT).length > 0) {
        throw new HttpError(409, 'A postmortem draft already exists. Generate again with replace to overwrite it.');
      }
      // One generation at a time per incident, across all API instances:
      // model calls are slow and cost money.
      const release = await cluster.acquireLock(`postmortem:${incident.id}`, LOCK_TTL_MS);
      if (!release) throw new HttpError(409, 'A draft is already being generated for this incident');
      try {
        const evidence = await buildEvidence(db, incident.id, doc.getText('notes').toString());
        let result;
        try {
          result = await generateDraft(model, evidence);
        } catch (err) {
          throw new HttpError(502, err instanceof Error ? err.message : 'Draft generation failed');
        }
        const generatedAt = new Date();
        const markdown = renderMarkdown(result.draft, { ref: incident.ref, model: model.name, usesAI: model.usesAI, generatedAt });

        const [postmortem] = await db
          .insert(postmortems)
          .values({
            incidentId: incident.id,
            content: markdown,
            draft: result.draft,
            stats: result.stats,
            model: model.name,
            generatedBy: user.id,
          })
          .onConflictDoUpdate({
            target: postmortems.incidentId,
            set: { content: markdown, draft: result.draft, stats: result.stats, model: model.name, generatedBy: user.id, status: 'draft', updatedAt: generatedAt },
          })
          .returning();

        // Put the draft in the shared editor; everyone in the room sees it appear.
        await docs.serverEdit(incident.id, user.id, (d) => {
          const text = d.getText(POSTMORTEM_TEXT);
          if (text.length) text.delete(0, text.length);
          text.insert(0, markdown);
        });

        const { statements, supported } = result.stats;
        const [event] = await db
          .insert(timelineEvents)
          .values({
            incidentId: incident.id,
            authorId: user.id,
            kind: 'postmortem_generated',
            body: `Postmortem draft generated: ${supported} of ${statements} statements cite evidence`,
            data: { model: model.name },
          })
          .returning();

        broadcaster.toIncident(incident.id, 'timeline:event', { ...event, author: { id: user.id, name: user.name } });
        broadcaster.toIncident(incident.id, 'postmortem:updated', postmortem);
        res.status(201).json({ postmortem });
      } finally {
        await release();
      }
    }),
  );

  return router;
}
