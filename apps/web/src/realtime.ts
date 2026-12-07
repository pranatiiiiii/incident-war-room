import { useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import { getToken } from './api';
import type { ChatMessage, Incident, Postmortem, PresenceUser, StatusUpdate, TimelineEvent } from './types';

export type ConnectionState = 'connecting' | 'live' | 'reconnecting';

interface Handlers {
  onEvent: (event: TimelineEvent) => void;
  onIncident: (incident: Incident) => void;
  onChat: (message: ChatMessage) => void;
  onStatusUpdate?: (update: StatusUpdate) => void;
  onPostmortem?: (postmortem: Postmortem) => void;
  /** Called after a reconnect so the page can refetch anything it missed. */
  onResync: () => void;
}

type Ack<T = unknown> = { ok: true; data: T } | { ok: false; error: string };

export function useIncidentRoom(incidentId: string | undefined, handlers: Handlers) {
  const [state, setState] = useState<ConnectionState>('connecting');
  const [presence, setPresence] = useState<PresenceUser[]>([]);
  // Bumped after every successful (re)join so other hooks know to resync.
  const [joinCount, setJoinCount] = useState(0);
  const [socket, setSocket] = useState<Socket | null>(null);
  const socketRef = useRef<Socket | null>(null);
  // Keep the latest handlers without reconnecting when they change.
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    if (!incidentId) return;
    const socket = io({ path: '/api/socket.io', auth: { token: getToken() }, transports: ['websocket'] });
    socketRef.current = socket;
    setSocket(socket);
    let hasConnected = false;

    socket.on('connect', async () => {
      const res: Ack<{ users: PresenceUser[] }> = await socket.emitWithAck('incident:join', incidentId);
      if (!res.ok) return;
      setPresence(res.data.users);
      setState('live');
      setJoinCount((n) => n + 1);
      if (hasConnected) handlersRef.current.onResync();
      hasConnected = true;
    });
    socket.on('disconnect', () => setState('reconnecting'));
    socket.io.on('reconnect_attempt', () => setState('reconnecting'));

    socket.on('presence:update', (p: { incidentId: string; users: PresenceUser[] }) => {
      if (p.incidentId === incidentId) setPresence(p.users);
    });
    socket.on('timeline:event', (e: TimelineEvent) => handlersRef.current.onEvent(e));
    socket.on('incident:updated', (i: Incident) => handlersRef.current.onIncident(i));
    socket.on('chat:message', (m: ChatMessage) => handlersRef.current.onChat(m));
    socket.on('status:update', (u: StatusUpdate) => handlersRef.current.onStatusUpdate?.(u));
    socket.on('postmortem:updated', (p: Postmortem) => handlersRef.current.onPostmortem?.(p));

    return () => {
      socket.emit('incident:leave', incidentId);
      socket.disconnect();
      socketRef.current = null;
      setSocket(null);
    };
  }, [incidentId]);

  async function sendChat(body: string): Promise<ChatMessage> {
    const socket = socketRef.current;
    if (!socket?.connected) throw new Error('Not connected. Reconnecting…');
    const res: Ack<ChatMessage> = await socket.timeout(5000).emitWithAck('chat:send', { incidentId, body });
    if (!res.ok) throw new Error(res.error);
    return res.data;
  }

  return { state, presence, sendChat, socket, joinCount };
}

/** Insert or replace by id, keeping list order. */
export function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i === -1) return [...list, item];
  const copy = list.slice();
  copy[i] = item;
  return copy;
}
