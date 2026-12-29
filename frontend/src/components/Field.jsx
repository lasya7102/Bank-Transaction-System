import { useId } from 'react';

export default function Field({ label, error, hint, ...props }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-sm font-medium">{label}</label>
      <input id={id} aria-invalid={!!error} aria-describedby={error ? `${id}-e` : undefined}
        className="w-full rounded-md border border-rule bg-surface px-3 py-2 text-sm placeholder:text-ink-soft" {...props} />
      {hint && !error && <p className="mt-1 text-xs text-ink-soft">{hint}</p>}
      {error && <p id={`${id}-e`} role="alert" className="mt-1 text-xs text-danger">{error}</p>}
    </div>
  );
}

export const Button = ({ loading, children, ...props }) => (
  <button disabled={loading || props.disabled}
    className="rounded-md bg-accent px-4 py-2 text-sm font-medium text-accent-ink disabled:opacity-60" {...props}>
    {loading ? 'Please wait…' : children}
  </button>
);
