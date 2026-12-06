import { useEffect, useRef, type KeyboardEvent } from 'react';
import type * as Y from 'yjs';
import { applyTextDiff, transformIndex } from '../collab';

interface Props {
  ytext: Y.Text;
  multiline?: boolean;
  placeholder?: string;
  className?: string;
  ariaLabel: string;
  maxLength?: number;
  onKeyDown?: (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
}

/**
 * An input/textarea bound to a Y.Text. The element is uncontrolled: local typing
 * is diffed into the shared text, and remote changes are written back while
 * keeping the local cursor on the same character.
 */
export default function CollabText({ ytext, multiline, placeholder, className, ariaLabel, maxLength, onKeyDown }: Props) {
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const lastValue = useRef('');

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.value = lastValue.current = ytext.toString();

    const onRemote = (event: Y.YTextEvent) => {
      if (event.transaction.local) return;
      const focused = document.activeElement === el;
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? 0;
      el.value = lastValue.current = ytext.toString();
      if (focused) el.setSelectionRange(transformIndex(start, event.delta), transformIndex(end, event.delta));
      if (multiline) autosize(el);
    };
    ytext.observe(onRemote);
    if (multiline) autosize(el);
    return () => ytext.unobserve(onRemote);
  }, [ytext, multiline]);

  const onInput = () => {
    const el = ref.current!;
    applyTextDiff(ytext, lastValue.current, el.value);
    lastValue.current = el.value;
    if (multiline) autosize(el);
  };

  const common = {
    ref,
    className,
    placeholder,
    maxLength,
    onKeyDown,
    onInput,
    'aria-label': ariaLabel,
    spellCheck: true,
  };
  return multiline ? <textarea {...common} rows={8} /> : <input {...common} />;
}

function autosize(el: HTMLTextAreaElement) {
  el.style.height = 'auto';
  el.style.height = `${Math.max(el.scrollHeight, 160)}px`;
}
