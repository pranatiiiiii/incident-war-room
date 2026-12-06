import * as Y from 'yjs';
import { roomFor } from './broadcaster.js';
import { MAX_UPDATE_BYTES, type DocStore } from './docs.js';
import type { attachRealtime } from './socket.js';

const toBytes = (value: unknown): Uint8Array | null => {
  if (value instanceof Uint8Array) return value; // Node Buffers are Uint8Arrays too
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
};

/**
 * Sync protocol over the existing authenticated socket:
 *   1. client -> doc:sync(stateVector)  server replies with what the client is missing
 *                                       plus its own state vector
 *   2. client -> doc:update(diff)       anything the server is missing (offline edits)
 *   3. after that, every local change is sent as doc:update and relayed to the room
 * Step 1 re-runs on every reconnect, which is how offline edits merge back in.
 */
export function registerDocSync(realtime: ReturnType<typeof attachRealtime>, store: DocStore) {
  realtime.addHandler((socket, ctx) => {
    socket.on('doc:sync', async (incidentId, stateVector, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      if (!ctx.joined(incidentId)) return reply({ ok: false, error: 'Join the incident first' });
      const sv = toBytes(stateVector);
      if (!sv) return reply({ ok: false, error: 'Invalid state vector' });
      try {
        const { doc } = await store.get(incidentId);
        reply({
          ok: true,
          data: { update: Y.encodeStateAsUpdate(doc, sv), stateVector: Y.encodeStateVector(doc) },
        });
      } catch (err) {
        console.error(err);
        reply({ ok: false, error: 'Could not load document' });
      }
    });

    socket.on('doc:update', async (incidentId, raw, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      if (!ctx.joined(incidentId)) return reply({ ok: false, error: 'Join the incident first' });
      const update = toBytes(raw);
      if (!update || update.byteLength === 0) return reply({ ok: false, error: 'Invalid update' });
      if (update.byteLength > MAX_UPDATE_BYTES) return reply({ ok: false, error: 'Update too large' });
      try {
        await store.applyUpdate(incidentId, update, socket.data.user.id);
      } catch {
        return reply({ ok: false, error: 'Malformed update' });
      }
      // Relay to everyone else in the room; the sender already has it.
      socket.to(roomFor(incidentId)).emit('doc:update', incidentId, update);
      reply({ ok: true });
    });
  });

  // When the last person leaves an incident, save its doc and free the memory.
  realtime.io.of('/').adapter.on('delete-room', (room: string) => {
    if (!room.startsWith('incident:')) return;
    const incidentId = room.slice('incident:'.length);
    store.unload(incidentId).catch((err) => console.error('unload failed', err));
  });
}
