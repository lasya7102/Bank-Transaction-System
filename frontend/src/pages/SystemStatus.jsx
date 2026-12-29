import { CheckCircle2, RefreshCw, XCircle } from 'lucide-react';
import { useHealth } from '../hooks/useHealth';

function Row({ label, ok, detail }) {
  return (
    <div className="flex items-center justify-between border-b border-rule py-4 last:border-0">
      <div>
        <p className="font-medium">{label}</p>
        {detail && <p className="text-sm text-ink-soft">{detail}</p>}
      </div>
      {ok ? <CheckCircle2 className="text-accent" aria-label="OK" /> : <XCircle className="text-danger" aria-label="Failing" />}
    </div>
  );
}

export default function SystemStatus() {
  const { loading, data, error, refresh } = useHealth();
  const db = data?.database;

  return (
    <div className="mx-auto max-w-2xl">
      <h1 className="text-2xl font-semibold tracking-tight">System status</h1>
      <p className="mt-1 text-ink-soft">Live check of the API and the database transaction engine.</p>

      <section className="mt-8 rounded-lg border border-rule bg-surface px-6">
        {loading && !data && <p className="py-6 text-ink-soft">Checking the server…</p>}
        {error && (
          <p role="alert" className="py-6 text-danger">
            {error}. Make sure the backend is running on port 5000 (see README).
          </p>
        )}
        {data && (
          <>
            <Row label="API server" ok detail="Responding to requests" />
            <Row label="Database connection" ok={!!db?.ok} detail={db?.ok ? 'Connected' : db?.reason} />
            <Row label="ACID transactions" ok={!!db?.transactions}
              detail={db?.transactions ? 'Replica set confirmed. Multi-document transactions work.' : 'Transactions unavailable. MongoDB must run as a replica set.'} />
          </>
        )}
      </section>

      <button onClick={refresh} disabled={loading}
        className="mt-6 inline-flex items-center gap-2 rounded-md bg-accent px-4 py-2 text-sm font-medium text-accent-ink disabled:opacity-60">
        <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
        {loading ? 'Checking…' : 'Check again'}
      </button>
    </div>
  );
}
