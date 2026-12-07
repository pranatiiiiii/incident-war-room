/**
 * Server -> client events. REST handlers publish through this interface so
 * they don't depend on Socket.io directly. Week 6 swaps the transport for
 * Redis pub/sub so several API instances can share rooms.
 */
export interface ServerToClientEvents {
  'timeline:event': (event: unknown) => void;
  'incident:updated': (incident: unknown) => void;
  'presence:update': (payload: { incidentId: string; users: PresenceUser[] }) => void;
  'chat:message': (message: unknown) => void;
  'status:update': (update: unknown) => void;
  'postmortem:updated': (postmortem: unknown) => void;
  'doc:update': (incidentId: string, update: Uint8Array) => void;
}

export interface PresenceUser {
  id: string;
  name: string;
}

export interface Broadcaster {
  toIncident<E extends keyof ServerToClientEvents>(
    incidentId: string,
    event: E,
    ...args: Parameters<ServerToClientEvents[E]>
  ): void;
}

export const noopBroadcaster: Broadcaster = { toIncident: () => {} };

export const roomFor = (incidentId: string) => `incident:${incidentId}`;
