const styles = {
  ACTIVE: 'border-accent text-accent',
  FROZEN: 'border-warn text-warn',
  CLOSED: 'border-rule text-ink-soft',
};
// Text label plus colour, so status is never conveyed by colour alone.
export default function StatusBadge({ status }) {
  return <span className={`rounded-full border px-2 py-0.5 text-xs font-medium ${styles[status] || styles.CLOSED}`}>{status}</span>;
}
