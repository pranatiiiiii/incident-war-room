export type Severity = 'sev1' | 'sev2' | 'sev3' | 'sev4';
export type Status = 'investigating' | 'identified' | 'monitoring' | 'resolved';

export interface User {
  id: string;
  name: string;
  email: string;
}

export interface Team {
  id: string;
  name: string;
  slug: string;
  role: 'owner' | 'admin' | 'member';
}

export interface Incident {
  id: string;
  ref: number;
  teamId: string;
  title: string;
  summary: string;
  severity: Severity;
  status: Status;
  commanderId: string | null;
  startedAt: string;
  resolvedAt: string | null;
  isPublic: boolean;
  publicTitle: string | null;
}

export interface StatusUpdate {
  id: string;
  incidentId: string;
  status: Status;
  message: string;
  createdAt: string;
}

export interface TimelineEvent {
  id: string;
  kind: string;
  body: string;
  data?: { originalAuthor?: { id: string; name: string } | null };
  occurredAt: string;
  author: { id: string; name: string } | null;
}

export interface PresenceUser {
  id: string;
  name: string;
}

export interface ChatMessage {
  id: string;
  incidentId: string;
  body: string;
  pinnedEventId: string | null;
  createdAt: string;
  author: { id: string; name: string } | null;
}

export interface Member {
  id: string;
  name: string;
  email: string;
  role: Team['role'];
}

export const STATUSES: Status[] = ['investigating', 'identified', 'monitoring', 'resolved'];
export const SEVERITIES: Severity[] = ['sev1', 'sev2', 'sev3', 'sev4'];
