import { useEffect, useMemo, useState } from 'react';
import type { Socket } from 'socket.io-client';
import * as Y from 'yjs';

type Ack<T = unknown> = { ok: true; data: T } | { ok: false; error: string };
const REMOTE = 'remote';

/**
 * Keeps a local Y.Doc in sync with the server copy for one incident.
 * Edits made while disconnected stay in the local doc and are merged in by
 * the state-vector handshake that runs after every (re)join.
 */
export function useIncidentDoc(incidentId: string | undefined, socket: Socket | null, joinCount: number, live: boolean) {
  const doc = useMemo(() => new Y.Doc(), [incidentId]);
  const [synced, setSynced] = useState(false);
  const [pendingOffline, setPendingOffline] = useState(false);

  useEffect(() => () => doc.destroy(), [doc]);

  // Send local edits as they happen (when online)
  useEffect(() => {
    if (!socket || !incidentId) return;
    const onLocal = (update: Uint8Array, origin: unknown) => {
      if (origin === REMOTE) return;
      if (socket.connected && live) socket.emit('doc:update', incidentId, update);
      else setPendingOffline(true);
    };
    const onRemote = (id: string, update: ArrayBuffer) => {
      if (id === incidentId) Y.applyUpdate(doc, new Uint8Array(update), REMOTE);
    };
    doc.on('update', onLocal);
    socket.on('doc:update', onRemote);
    return () => {
      doc.off('update', onLocal);
      socket.off('doc:update', onRemote);
    };
  }, [doc, socket, incidentId, live]);

  // Handshake after each join: pull what we're missing, push what the server is missing
  useEffect(() => {
    if (!socket || !incidentId || joinCount === 0) return;
    let cancelled = false;
    (async () => {
      const res: Ack<{ update: ArrayBuffer; stateVector: ArrayBuffer }> = await socket.emitWithAck(
        'doc:sync',
        incidentId,
        Y.encodeStateVector(doc),
      );
      if (cancelled || !res.ok) return;
      Y.applyUpdate(doc, new Uint8Array(res.data.update), REMOTE);
      const missing = Y.encodeStateAsUpdate(doc, new Uint8Array(res.data.stateVector));
      // An empty update is 2 bytes; skip the round trip when there is nothing to send
      if (missing.byteLength > 2) await socket.emitWithAck('doc:update', incidentId, missing);
      if (!cancelled) {
        setSynced(true);
        setPendingOffline(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [doc, socket, incidentId, joinCount]);

  return { doc, synced, pendingOffline };
}

/** Re-render whenever a Yjs type (or anything inside it) changes. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useYDeep(type: Y.AbstractType<any>) {
  const [, setVersion] = useState(0);
  useEffect(() => {
    const bump = () => setVersion((v) => v + 1);
    type.observeDeep(bump);
    return () => type.unobserveDeep(bump);
  }, [type]);
}

/** Apply the difference between two strings to a Y.Text as one delete + insert. */
export function applyTextDiff(ytext: Y.Text, before: string, after: string) {
  if (before === after) return;
  let start = 0;
  const maxStart = Math.min(before.length, after.length);
  while (start < maxStart && before[start] === after[start]) start++;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--;
    endAfter--;
  }
  ytext.doc!.transact(() => {
    if (endBefore > start) ytext.delete(start, endBefore - start);
    if (endAfter > start) ytext.insert(start, after.slice(start, endAfter));
  });
}

/**
 * Shift a cursor index through a remote change so it stays on the same character.
 * Walks the delta in new-text coordinates: text inserted before the cursor pushes
 * it right, text deleted before it pulls it left.
 */
export function transformIndex(index: number, delta: Y.YTextEvent['delta']) {
  let pos = 0;
  let cursor = index;
  for (const op of delta) {
    if (pos > cursor) break;
    if (op.retain) pos += op.retain;
    else if (typeof op.insert === 'string') {
      if (pos < cursor) cursor += op.insert.length;
      pos += op.insert.length;
    } else if (op.delete) {
      if (pos < cursor) cursor -= Math.min(op.delete, cursor - pos);
    }
  }
  return cursor;
}
