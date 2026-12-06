import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { applyTextDiff, transformIndex } from './collab';

/** Apply a remote edit and return the text plus where a cursor at `cursor` should end up. */
function remoteEdit(initial: string, cursor: number, edit: (t: Y.Text) => void) {
  const doc = new Y.Doc();
  const text = doc.getText('t');
  text.insert(0, initial);
  let moved = cursor;
  text.observe((e) => (moved = transformIndex(cursor, e.delta)));
  edit(text);
  return { text: text.toString(), cursor: moved };
}

describe('transformIndex', () => {
  it.each([
    ['insert before the cursor', (t: Y.Text) => t.insert(0, 'XX'), 'XXhello world', 8],
    ['insert after the cursor', (t: Y.Text) => t.insert(8, 'YY'), 'hello woYYrld', 6],
    ['insert exactly at the cursor', (t: Y.Text) => t.insert(6, 'ZZ'), 'hello ZZworld', 6],
    ['delete before the cursor', (t: Y.Text) => t.delete(0, 3), 'lo world', 3],
    ['delete spanning the cursor', (t: Y.Text) => t.delete(4, 4), 'hellrld', 4],
    ['delete after the cursor', (t: Y.Text) => t.delete(8, 2), 'hello wod', 6],
  ])('keeps the cursor on the same character: %s', (_name, edit, text, cursor) => {
    expect(remoteEdit('hello world', 6, edit)).toEqual({ text, cursor });
  });
});

describe('applyTextDiff', () => {
  it('turns a local edit into a minimal change', () => {
    const doc = new Y.Doc();
    const text = doc.getText('t');
    text.insert(0, 'Restart service');
    const deltas: unknown[] = [];
    text.observe((e) => deltas.push(e.delta));

    applyTextDiff(text, 'Restart service', 'Restart the service');
    expect(text.toString()).toBe('Restart the service');
    expect(deltas[0]).toEqual([{ retain: 8 }, { insert: 'the ' }]);

    applyTextDiff(text, 'Restart the service', 'Restart service now');
    expect(text.toString()).toBe('Restart service now');
  });

  it('merges with a concurrent remote edit instead of overwriting it', () => {
    const a = new Y.Doc();
    const b = new Y.Doc();
    a.getText('t').insert(0, 'Check logs');
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));

    applyTextDiff(a.getText('t'), 'Check logs', 'Check API logs');
    applyTextDiff(b.getText('t'), 'Check logs', 'Check logs now');
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));

    expect(a.getText('t').toString()).toBe('Check API logs now');
    expect(b.getText('t').toString()).toBe('Check API logs now');
  });
});
