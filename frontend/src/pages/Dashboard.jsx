import { useEffect, useState } from 'react';
import { insightService } from '../services/api';
import { Skeleton } from '../components/ui';
import { formatPaise } from '../utils/format';

export default function Dashboard() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(false);
  useEffect(() => { insightService.analytics().then(setData).catch(() => setError(true)); }, []);
  if (error) return <p role="alert">Could not load your dashboard. Reload to try again.</p>;
  if (!data) return <Skeleton rows={4} />;
  const max = Math.max(1, ...data.months.flatMap((m) => [m.sent, m.received]));
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold">Dashboard</h1>
      <div className="grid gap-4 sm:grid-cols-3">
        {[['Total balance', data.totalBalance], ['Money sent', data.totalSent], ['Money received', data.totalReceived]].map(([label, value]) => (
          <div key={label} className="border border-rule bg-surface p-4"><p className="text-ink-soft">{label}</p><p className="text-xl font-semibold">{formatPaise(value)}</p></div>
        ))}
      </div>
      <section>
        <h2 className="font-semibold">Accounts</h2>
        {data.accounts.length === 0 && <p className="text-ink-soft">Open an account to see balances.</p>}
        {data.accounts.map((a) => <p key={a.accountNumber}>{a.type} {a.accountNumber}: {formatPaise(a.balance)}</p>)}
      </section>
      <section>
        <h2 className="font-semibold">Last 6 active months</h2>
        {data.months.length === 0 && <p className="text-ink-soft">No completed transfers yet.</p>}
        {data.months.map((m) => (
          <div key={m.month} className="my-2">
            <p>{m.month}</p>
            {['sent', 'received'].map((k) => (
              <div key={k} className="flex items-center gap-2 text-sm">
                <span className="w-16">{k}</span>
                <span className="h-3 flex-1"><span className={`block h-3 ${k === 'sent' ? 'bg-ink-soft' : 'bg-accent'}`} style={{ width: `${(m[k] / max) * 100}%` }} /></span>
                <span>{formatPaise(m[k])}</span>
              </div>
            ))}
          </div>
        ))}
      </section>
      <section>
        <h2 className="font-semibold">Your transfers by status</h2>
        <p>{Object.entries(data.statuses).map(([s, n]) => `${s}: ${n}`).join(' · ') || 'None yet.'}</p>
        <h2 className="mt-4 font-semibold">Recent</h2>
        {data.recent.length === 0 && <p className="text-ink-soft">No transactions yet.</p>}
        {data.recent.map((t) => <p key={t.reference}>{t.reference} · {t.status} · {formatPaise(t.amount)}</p>)}
      </section>
    </div>
  );
}
