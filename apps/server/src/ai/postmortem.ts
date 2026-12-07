import type { Evidence } from './evidence.js';
import type { DraftModel } from './models.js';
import {
  draftSchema,
  type DraftStats,
  type GroundedActionItem,
  type GroundedClaim,
  type GroundedDraft,
  type GroundedTimelineEntry,
  type RawDraft,
} from './schema.js';

type RawClaim = { text: string; cites: string[] };

/**
 * Check every citation against the evidence. Statements without a real source
 * are kept but flagged, so reviewers see exactly what to verify instead of the
 * draft silently dropping (or trusting) them.
 */
export function ground(raw: RawDraft, evidence: Evidence): { draft: GroundedDraft; stats: DraftStats } {
  const stats: DraftStats = { statements: 0, supported: 0, invalidCitations: 0 };

  const claimOf = (c: RawClaim): GroundedClaim => {
    const unique = [...new Set(c.cites.map((id) => id.trim().toUpperCase()))];
    const cites = unique.filter((id) => evidence.byId.has(id));
    const invalidCites = unique.filter((id) => !evidence.byId.has(id));
    stats.statements++;
    if (cites.length) stats.supported++;
    stats.invalidCitations += invalidCites.length;
    return { text: c.text.trim(), cites, unsupported: cites.length === 0, invalidCites };
  };

  const claims = (list: RawClaim[]) => list.filter((c) => c.text.trim()).map(claimOf);

  const timeline: GroundedTimelineEntry[] = claims(raw.timeline).map((c) => {
    // The time comes from the evidence, never from the model
    const times = c.cites.map((id) => evidence.byId.get(id)!.at).filter((t): t is Date => !!t);
    const at = times.length ? new Date(Math.min(...times.map((t) => t.getTime()))).toISOString() : null;
    return { ...c, at };
  });
  timeline.sort((a, b) => (a.at && b.at ? a.at.localeCompare(b.at) : a.at ? -1 : b.at ? 1 : 0));

  const members = new Map(evidence.memberNames.map((n) => [n.toLowerCase(), n]));
  const actionItems: GroundedActionItem[] = raw.actionItems
    .filter((a) => a.title.trim())
    .map((a) => ({
      ...claimOf({ text: a.title, cites: a.cites }),
      owner: (a.owner && members.get(a.owner.trim().toLowerCase())) ?? null,
    }));

  const draftBody = {
      title: raw.title.trim(),
      summary: claims(raw.summary),
      impact: claims(raw.impact),
      timeline,
      rootCause: claims(raw.rootCause),
      resolution: claims(raw.resolution),
      wentWell: claims(raw.wentWell),
      wentWrong: claims(raw.wentWrong),
      actionItems,
  };
  const cited = new Set(
    [draftBody.summary, draftBody.impact, draftBody.timeline, draftBody.rootCause, draftBody.resolution, draftBody.wentWell, draftBody.wentWrong, draftBody.actionItems]
      .flat()
      .flatMap((c) => c.cites),
  );
  const sources: GroundedDraft['sources'] = {};
  for (const id of cited) {
    const it = evidence.byId.get(id)!;
    sources[id] = { source: it.source, at: it.at?.toISOString() ?? null, author: it.author, kind: it.kind, text: it.text };
  }
  return { draft: { ...draftBody, sources }, stats };
}

/** Run the model, validate its output shape, and ground it. One retry on malformed output. */
export async function generateDraft(model: DraftModel, evidence: Evidence) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const output = await model.draft(evidence);
    const parsed = draftSchema.safeParse(output);
    if (parsed.success) return ground(parsed.data, evidence);
    lastError = parsed.error;
  }
  throw new Error(`The model returned an invalid draft: ${String(lastError).slice(0, 200)}`);
}

const fmtCites = (c: GroundedClaim) =>
  c.unsupported ? ' **[needs source]**' : ` [${c.cites.join(', ')}]`;

const bullets = (list: GroundedClaim[], empty: string) =>
  list.length ? list.map((c) => `- ${c.text}${fmtCites(c)}`).join('\n') : `_${empty}_`;

/** Markdown the team edits together. Citations stay inline so sources survive editing. */
export function renderMarkdown(
  draft: GroundedDraft,
  meta: { ref: number; model: string; usesAI: boolean; generatedAt: Date },
) {
  const time = (iso: string | null) => (iso ? iso.slice(11, 16) : '--:--');
  const how = meta.usesAI ? `AI draft (${meta.model})` : 'Draft assembled from the incident record (no AI model configured)';
  return [
    `# Postmortem: ${draft.title}`,
    '',
    `INC-${meta.ref} · ${how} · ${meta.generatedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    'Every statement cites the evidence it is based on. Review anything marked [needs source] before sharing.',
    '',
    '## Summary',
    bullets(draft.summary, 'Add a summary.'),
    '',
    '## Impact',
    bullets(draft.impact, 'Describe who was affected and for how long.'),
    '',
    '## Timeline (UTC)',
    draft.timeline.length
      ? draft.timeline.map((t) => `- ${time(t.at)} ${t.text}${fmtCites(t)}`).join('\n')
      : '_No key events recorded._',
    '',
    '## Root cause',
    bullets(draft.rootCause, 'Not established by the incident record. Fill this in as a team.'),
    '',
    '## Resolution',
    bullets(draft.resolution, 'Describe how the incident was resolved.'),
    '',
    '## What went well',
    bullets(draft.wentWell, 'Add what went well.'),
    '',
    '## What could be improved',
    bullets(draft.wentWrong, 'Add what could be improved.'),
    '',
    '## Action items',
    draft.actionItems.length
      ? draft.actionItems.map((a) => `- [ ] ${a.text}${a.owner ? ` (owner: ${a.owner})` : ''}${fmtCites(a)}`).join('\n')
      : '_No action items yet._',
    '',
  ].join('\n');
}
