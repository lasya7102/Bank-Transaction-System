const styles = { COMPLETED: 'border-accent text-accent', PENDING: 'border-warn text-warn', FAILED: 'border-danger text-danger', REVERSED: 'border-rule text-ink-soft' };
export default function TxnStatusBadge({ status }) {
  return <span className={`rounded-full border px-2 py-0.5 text-xs font-medium ${styles[status] || styles.REVERSED}`}>{status}</span>;
}
