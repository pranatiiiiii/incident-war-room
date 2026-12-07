import { randomUUID } from 'node:crypto';
import { createAdapter } from '@socket.io/redis-adapter';
import { createClient } from 'redis';

/**
 * Coordination between API instances. With one instance everything is local;
 * with several, Redis carries Yjs updates between their in-memory docs and
 * provides locks.
 */
export type DocMessage =
  // A client's edit, already relayed to clients on every node by the Socket.io adapter
  | { type: 'update'; incidentId: string; userId: string; update: Uint8Array }
  // A node just loaded this doc and wants edits other nodes haven't saved yet
  | { type: 'request'; incidentId: string }
  // Reply to a request: a peer's full state for the doc
  | { type: 'state'; incidentId: string; update: Uint8Array };

export interface Cluster {
  nodeId: string;
  publish(message: DocMessage): Promise<void>;
  onMessage(handler: (message: DocMessage) => void): void;
  /** Returns a release function, or null if someone else holds the lock. */
  acquireLock(key: string, ttlMs: number): Promise<(() => Promise<void>) | null>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

/** Single-instance mode: nothing to coordinate. */
export class LocalCluster implements Cluster {
  nodeId = randomUUID();
  private locks = new Map<string, number>();
  async publish() {}
  onMessage() {}
  async acquireLock(key: string, ttlMs: number) {
    const now = Date.now();
    if ((this.locks.get(key) ?? 0) > now) return null;
    this.locks.set(key, now + ttlMs);
    return async () => {
      this.locks.delete(key);
    };
  }
  async ping() {
    return true;
  }
  async close() {}
}

const CHANNEL = 'warroom:docs';
// Delete the lock only if we still own it, so an expired lock taken over by
// another node isn't released by mistake.
const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

const encode = (nodeId: string, m: DocMessage) =>
  JSON.stringify({ ...m, nodeId, update: 'update' in m ? Buffer.from(m.update).toString('base64') : undefined });

export async function createRedisInfra(url: string) {
  const pub = createClient({ url });
  const sub = pub.duplicate();
  const docsPub = pub.duplicate();
  const docsSub = pub.duplicate();
  for (const c of [pub, sub, docsPub, docsSub]) c.on('error', (err) => console.error('redis error', err.message));
  await Promise.all([pub.connect(), sub.connect(), docsPub.connect(), docsSub.connect()]);

  const nodeId = randomUUID();
  const handlers: ((m: DocMessage) => void)[] = [];

  await docsSub.subscribe(CHANNEL, (raw) => {
    try {
      const parsed = JSON.parse(raw);
      if (parsed.nodeId === nodeId) return; // our own message
      const message = (parsed.update ? { ...parsed, update: new Uint8Array(Buffer.from(parsed.update, 'base64')) } : parsed) as DocMessage;
      for (const h of handlers) h(message);
    } catch (err) {
      console.error('bad cluster message', err);
    }
  });

  const cluster: Cluster = {
    nodeId,
    async publish(message) {
      await docsPub.publish(CHANNEL, encode(nodeId, message));
    },
    onMessage(handler) {
      handlers.push(handler);
    },
    async acquireLock(key, ttlMs) {
      const token = randomUUID();
      const ok = await docsPub.sendCommand(['SET', `warroom:lock:${key}`, token, 'NX', 'PX', String(ttlMs)]);
      if (String(ok) !== 'OK') return null;
      return async () => {
        await docsPub.eval(RELEASE, { keys: [`warroom:lock:${key}`], arguments: [token] });
      };
    },
    async ping() {
      try {
        return (await docsPub.ping()) === 'PONG';
      } catch {
        return false;
      }
    },
    async close() {
      await Promise.allSettled([docsSub.unsubscribe(CHANNEL)]);
      await Promise.allSettled([pub.quit(), sub.quit(), docsPub.quit(), docsSub.quit()]);
    },
  };

  return { adapter: createAdapter(pub, sub), cluster };
}
