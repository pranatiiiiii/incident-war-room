const PALETTE = ['#5b9dff', '#3fcf8e', '#ff9a3c', '#c084fc', '#f472b6', '#2dd4bf', '#e8c547'];

function colorFor(name: string) {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[hash % PALETTE.length];
}

export function Avatar({ name, size = 'md', title }: { name: string; size?: 'sm' | 'md'; title?: string }) {
  const color = colorFor(name);
  return (
    <span
      className={`avatar ${size === 'sm' ? 'small-avatar' : ''}`}
      title={title ?? name}
      style={{ borderColor: color, color }}
    >
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}
