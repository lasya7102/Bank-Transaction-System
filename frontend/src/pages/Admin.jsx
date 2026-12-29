import { useCallback, useEffect, useState } from 'react';
import { insightService } from '../services/api';
import { useAuth } from '../context/AuthContext';
import { ConfirmDialog, Skeleton, useToast } from '../components/ui';
import { formatPaise } from '../utils/format';

const TABS = ['overview', 'users', 'accounts', 'transactions', 'audit-logs', 'suspicious'];
const SEARCH = { users: 'search', accounts: 'accountNumber', transactions: 'reference' };
const describe = {
  users: (u) => `${u.name} · ${u.email} · ${u.role} · ${u.status}`,
  accounts: (a) => `${a.accountNumber} · ${a.type} · ${a.status} · ${formatPaise(a.balance)}`,
  transactions: (t) => `${t.reference} · ${t.status} · ${formatPaise(t.amount)} · ${t.fromAccountNumber} → ${t.toAccountNumber}`,
  'audit-logs': (l) => `${new Date(l.createdAt).toLocaleString('en-IN')} · ${l.action} · ${l.outcome} · ${l.targetId || ''}`,
  suspicious: (f) => `${f.rule} · user ${f.userId}${f.count ? ` · ${f.count}` : ''}`,
};

export default function Admin() {
  const { user } = useAuth();
  const [tab, setTab] = useState('overview');
  const [page, setPage] = useState(1);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [reason, setReason] = useState('');
  const [pending, setPending] = useState(null);
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [detail, setDetail] = useState(null);
  const toast = useToast();

  const load = useCallback(() => {
    const paged = !['overview', 'suspicious'].includes(tab);
    return insightService.admin(tab, paged ? { page, ...(query && { [SEARCH[tab]]: query }) } : undefined)
      .then((data) => setResult({ tab, data }))
      .catch((e) => setError(e.response?.data?.error?.message || 'Request failed'));
  }, [tab, page, query]);
  useEffect(() => { setResult(null); setError(''); load(); }, [load]);

  if (user?.role !== 'ADMIN') return <p>You do not have access to this page.</p>; // the API enforces this too
  const data = result?.tab === tab ? result.data : null;
  const rows = data?.items || data?.flags;
  const act = async (a) => {
    setError('');
    try { if (tab === 'users') await insightService.setUserStatus(a.id, a.status === 'SUSPENDED' ? 'reactivate' : 'suspend', reason);
      else await insightService.setStatus(a.id, a.status === 'FROZEN' ? 'unfreeze' : 'freeze', reason);
      setReason(''); toast('Status updated'); await load(); }
    catch (e) { setError(e.response?.data?.error?.message || 'Request failed'); }
  };

  const open = (row) => insightService.admin(`${tab}/${row.id}`).then(setDetail).catch(() => setError('Could not load details'));
  const verb = (row) => (tab === 'users' ? (row.status === 'SUSPENDED' ? 'Reactivate' : 'Suspend') : (row.status === 'FROZEN' ? 'Unfreeze' : 'Freeze'));
  const actionable = (row) => (tab === 'users' ? row.role !== 'ADMIN' : tab === 'accounts' && row.status !== 'CLOSED');

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold">Admin</h1>
      <div className="flex flex-wrap gap-2">
        {TABS.map((t) => <button key={t} aria-pressed={t === tab} onClick={() => { setTab(t); setPage(1); setInput(''); setQuery(''); setDetail(null); setReason(''); }} className={`border border-rule px-3 py-1 ${t === tab ? 'text-accent' : ''}`}>{t}</button>)}
      </div>
      {error && <p role="alert">{error}</p>}
      {!data && !error && <Skeleton />}
      {tab === 'overview' && data && (
        <ul>
          <li>Users: {data.users}</li>
          {['accounts', 'transactions'].map((k) => <li key={k}>{k}: {Object.entries(data[k]).map(([s, n]) => `${s} ${n}`).join(', ') || 'none'}</li>)}
        </ul>
      )}
      {SEARCH[tab] && (
        <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); setError(''); setPage(1); setQuery(input.trim()); }}>
          <input aria-label="Search" placeholder={tab === 'users' ? 'Name or email' : `Exact ${tab === 'accounts' ? 'account number' : 'reference'}`} className="border border-rule bg-surface px-2 py-1" value={input} onChange={(e) => setInput(e.target.value)} />
          <button className="border border-rule px-3 py-1">Search</button>
        </form>
      )}
      {(tab === 'accounts' || tab === 'users') && <label className="block">Reason for a status change (5+ characters) <input className="border border-rule bg-surface px-2 py-1" value={reason} onChange={(e) => setReason(e.target.value)} /></label>}
      {rows?.length === 0 && <p className="text-ink-soft">Nothing to show.</p>}
      {rows?.map((row, i) => (
        <div key={i} className="flex flex-wrap justify-between gap-2 border-b border-rule py-2">
          <span className="break-all">{describe[tab](row)}</span>
          <span className="flex gap-3">
            {SEARCH[tab] && <button onClick={() => open(row)}>Details</button>}
            {actionable(row) && <button disabled={reason.trim().length < 5} onClick={() => setPending(row)} className="disabled:opacity-40">{verb(row)}</button>}
          </span>
        </div>
      ))}
      {detail && (
        <section className="border border-rule bg-surface p-3">
          <button onClick={() => setDetail(null)}>Close details</button>
          <pre className="mt-2 overflow-x-auto text-sm">{JSON.stringify(detail, null, 2)}</pre>
        </section>
      )}
      {pending && (
        <ConfirmDialog title={`${verb(pending)} ${pending.accountNumber || pending.email}?`} confirmLabel="Confirm"
          onCancel={() => setPending(null)} onConfirm={() => { setPending(null); act(pending); }}>Reason: {reason}</ConfirmDialog>
      )}
      {data?.total > data?.limit && (
        <div className="flex gap-3">
          <button disabled={page === 1} onClick={() => setPage(page - 1)}>Newer</button>
          <button disabled={page * data.limit >= data.total} onClick={() => setPage(page + 1)}>Older</button>
        </div>
      )}
    </div>
  );
}
