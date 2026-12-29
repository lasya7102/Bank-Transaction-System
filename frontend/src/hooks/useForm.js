import { useState } from 'react';

// Runs an async submit once at a time (blocks double-clicks), and maps server validation errors to fields.
export function useSubmit(action) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState({});

  const submit = async (e) => {
    e?.preventDefault();
    if (loading) return;
    setLoading(true); setError(''); setFieldErrors({});
    try { await action(); return true; }
    catch (err) {
      if (Array.isArray(err.details)) setFieldErrors(Object.fromEntries(err.details.map((d) => [d.field, d.message])));
      setError(err.message);
      return false;
    } finally { setLoading(false); }
  };
  return { submit, loading, error, fieldErrors };
}
