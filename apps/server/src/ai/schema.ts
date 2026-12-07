import { z } from 'zod';

const cites = z.array(z.string().max(10)).max(8).describe('Evidence ids supporting this statement, e.g. ["E3","C2"]');
const claim = z.object({ text: z.string().min(1).max(600), cites });

/** What the model must return. Every statement carries citations. */
export const draftSchema = z.object({
  title: z.string().min(1).max(200).describe('Short postmortem title'),
  summary: z.array(claim).min(1).max(4).describe('What happened, in 1-4 statements'),
  impact: z.array(claim).max(5).describe('Who or what was affected and for how long'),
  timeline: z.array(claim).max(25).describe('Key moments in order; cite the event for each'),
  rootCause: z.array(claim).max(5).describe('Cause, only if the evidence supports it; otherwise leave empty'),
  resolution: z.array(claim).max(4).describe('How it was fixed'),
  wentWell: z.array(claim).max(6),
  wentWrong: z.array(claim).max(6),
  actionItems: z
    .array(
      z.object({
        title: z.string().min(1).max(200),
        owner: z.string().max(100).nullable().describe('A team member name from the evidence, or null'),
        cites,
      }),
    )
    .max(10),
});

export type RawDraft = z.infer<typeof draftSchema>;

/** JSON schema for the model's tool definition. */
export const draftJsonSchema = (() => {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { $schema, ...schema } = z.toJSONSchema(draftSchema) as Record<string, unknown>;
  return schema;
})();

// ---- Validated, grounded output ----

export interface GroundedClaim {
  text: string;
  cites: string[];
  /** True when no valid citation backs this statement. Shown as "needs a source". */
  unsupported: boolean;
  /** Citations the model made up (ids that don't exist). */
  invalidCites: string[];
}

export interface GroundedTimelineEntry extends GroundedClaim {
  /** Taken from the earliest cited event, never from the model. */
  at: string | null;
}

export interface GroundedActionItem extends GroundedClaim {
  owner: string | null;
}

export interface GroundedDraft {
  title: string;
  summary: GroundedClaim[];
  impact: GroundedClaim[];
  timeline: GroundedTimelineEntry[];
  rootCause: GroundedClaim[];
  resolution: GroundedClaim[];
  wentWell: GroundedClaim[];
  wentWrong: GroundedClaim[];
  actionItems: GroundedActionItem[];
  /** Snapshot of every cited evidence item, so the UI can show what a citation says. */
  sources: Record<string, { source: string; at: string | null; author: string | null; kind?: string; text: string }>;
}

export interface DraftStats {
  statements: number;
  supported: number;
  invalidCitations: number;
}
