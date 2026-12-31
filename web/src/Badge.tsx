export const countLabel = (count: number) => (count > 99 ? '99+' : String(count));

// The key restarts the animation whenever the count changes
export function Badge({ count }: { count: number }) {
  if (!count) return null;
  return <span className="badge" key={count}>{countLabel(count)}<span className="sr"> unread</span></span>;
}
