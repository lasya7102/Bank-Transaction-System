import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Download, Search, X } from 'lucide-react';
import TxnStatusBadge from '../components/TxnStatusBadge';
import { useAccounts } from '../hooks/useAccounts';
import { useDebounce } from '../hooks/useDebounce';
import { historyService } from '../services/api';
import { formatDateTime, formatPaise, groupAccountNumber } from '../utils/format';

const EMPTY = { direction: 'ALL', status: '', accountId: '', from: '', to: '', minAmount: '', maxAmount: '', q: '', sort: 'createdAt', order: 'desc' };
const field = 'rounded-md border border-rule bg-surface px-2 py-1.5 text-sm';

function Amount({ item }) {
  if (item.direction === 'INTERNAL') return <span className="num">{formatPaise(item.amount)} <span className="text-xs text-ink-soft">(own accounts)</span></span>;
  const credit = item.direction === 'CREDIT';
  return <span className={`num font-medium ${credit ? 'text-accent' : ''} ${item.status === 'FAILED' ? 'line-through opacity-60' : ''}`}>
    <span className="sr-only">{credit ? 'Credit ' : 'Debit '}</span>{credit ? '+' : '−'}{formatPaise(item.amount)}</span>;
}

export default function Transactions() {
  const [params] = useSearchParams();
  const [filters, setFilters] = useState({ ...EMPTY, accountId: params.get('accountId') || '' });
  const debouncedQ = useDebounce(filters.q);
  const { accounts } = useAccounts(true);
  const [cursors, setCursors] = useState([undefined]);   // cursors[i] = the cursor that opens page i; going back is just popping
  const [state, setState] = useState({ loading: true, items: [], next: null, total: null, error: '' });
  const request = useRef(0);

  const effective = { ...filters, q: debouncedQ };
  const key = JSON.stringify(effective);
  useEffect(() => { setCursors([undefined]); }, [key]);   // any filter change goes back to page one

  const page = cursors.length - 1; const cursor = cursors[page];
  useEffect(() => {
    const id = ++request.current;                          // ignore answers to requests that have since been replaced
    setState((s) => ({ ...s, loading: true, error: '' }));
    historyService.list({ ...effective, cursor, limit: 20, includeTotal: page === 0 })
      .then((d) => { if (id === request.current) setState((s) => ({ loading: false, items: d.items, next: d.nextCursor, total: page === 0 ? d.total : s.total, error: '' })); })
      .catch((e) => { if (id === request.current) setState((s) => ({ ...s, loading: false, items: [], error: e.message })); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, cursor]);

  const set = (k) => (e) => setFilters((f) => ({ ...f, [k]: e.target.value }));
  const dirty = JSON.stringify(filters) !== JSON.stringify(EMPTY);
  const toggleSort = (col) => setFilters((f) => ({ ...f, sort: col, order: f.sort === col && f.order === 'desc' ? 'asc' : 'desc' }));
  const arrow = (col) => (filters.sort === col ? (filters.order === 'desc' ? ' ↓' : ' ↑') : '');

  return (
    <div className="mx-auto max-w-5xl">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-2xl font-semibold tracking-tight">Transactions</h1><p className="mt-1 text-ink-soft">Everything that moved, or tried to move, through your accounts. Times are India time.</p></div>
        <a href={historyService.exportUrl(effective)} download className="inline-flex items-center gap-2 rounded-md border border-rule px-3 py-2 text-sm hover:bg-paper"><Download size={16} /> Export CSV</a>
      </div>

      <section aria-label="Filters" className="mt-5 grid gap-3 rounded-lg border border-rule bg-surface p-4 sm:grid-cols-2 lg:grid-cols-4">
        <label className="relative sm:col-span-2 lg:col-span-2"><span className="sr-only">Search</span>
          <Search size={16} className="absolute left-2.5 top-2.5 text-ink-soft" />
          <input value={filters.q} onChange={set('q')} maxLength={64} placeholder="Search reference, description or account number" className={`${field} w-full pl-8`} /></label>
        <label className="text-sm">Show<select value={filters.direction} onChange={set('direction')} className={`${field} mt-1 block w-full`}><option value="ALL">All</option><option value="DEBIT">Money out</option><option value="CREDIT">Money in</option></select></label>
        <label className="text-sm">Status<select value={filters.status} onChange={set('status')} className={`${field} mt-1 block w-full`}><option value="">Any</option><option>COMPLETED</option><option>PENDING</option><option>FAILED</option><option>REVERSED</option></select></label>
        <label className="text-sm">Account<select value={filters.accountId} onChange={set('accountId')} className={`${field} mt-1 block w-full`}><option value="">All accounts</option>
          {accounts.map((a) => <option key={a.id} value={a.id}>{a.nickname || a.type} · {groupAccountNumber(a.accountNumber).slice(-9)}{a.status === 'CLOSED' ? ' (closed)' : ''}</option>)}</select></label>
        <label className="text-sm">From<input type="date" value={filters.from} onChange={set('from')} className={`${field} mt-1 block w-full`} /></label>
        <label className="text-sm">To<input type="date" value={filters.to} onChange={set('to')} className={`${field} mt-1 block w-full`} /></label>
        <label className="text-sm">Min amount (₹)<input inputMode="decimal" value={filters.minAmount} onChange={set('minAmount')} className={`${field} mt-1 block w-full`} /></label>
        <label className="text-sm">Max amount (₹)<input inputMode="decimal" value={filters.maxAmount} onChange={set('maxAmount')} className={`${field} mt-1 block w-full`} /></label>
        {dirty && <button onClick={() => setFilters(EMPTY)} className="inline-flex items-center gap-1 self-end text-sm text-ink-soft underline"><X size={14} /> Clear filters</button>}
      </section>

      {state.error && <p role="alert" className="mt-4 text-danger">{state.error}</p>}
      <p className="mt-4 text-sm text-ink-soft" aria-live="polite">{state.loading ? 'Loading…' : state.total != null ? `${state.total} matching transaction${state.total === 1 ? '' : 's'}` : ''}</p>

      {!state.loading && !state.error && state.items.length === 0 ? (
        <div className="mt-2 rounded-lg border border-dashed border-rule p-10 text-center">
          <p className="font-medium">{dirty ? 'No transactions match these filters' : 'No transactions yet'}</p>
          <p className="mt-1 text-sm text-ink-soft">{dirty ? 'Try widening the dates or clearing a filter.' : 'They appear here after your first transfer.'}</p>
        </div>
      ) : (
        <div className={`mt-2 overflow-x-auto rounded-lg border border-rule bg-surface ${state.loading ? 'opacity-60' : ''}`}>
          <table className="w-full text-sm">
            <thead className="border-b border-rule text-left text-ink-soft"><tr>
              <th className="px-4 py-3 font-medium"><button onClick={() => toggleSort('createdAt')} aria-label="Sort by date">Date{arrow('createdAt')}</button></th>
              <th className="px-4 py-3 font-medium">Details</th>
              <th className="px-4 py-3 text-right font-medium"><button onClick={() => toggleSort('amount')} aria-label="Sort by amount">Amount{arrow('amount')}</button></th>
              <th className="px-4 py-3 font-medium">Status</th></tr></thead>
            <tbody className="divide-y divide-rule">
              {state.items.map((t) => (
                <tr key={t.id} className="hover:bg-paper">
                  <td className="whitespace-nowrap px-4 py-3">{formatDateTime(t.createdAt)}</td>
                  <td className="px-4 py-3">
                    <Link to={`/transactions/${t.reference}`} className="font-medium text-accent underline">{t.type === 'REVERSAL' ? 'Reversal' : t.direction === 'CREDIT' ? `From ${t.counterparty.holderName}` : t.direction === 'INTERNAL' ? 'Between your accounts' : `To ${t.counterparty.holderName}`}</Link>
                    <span className="num block text-xs text-ink-soft">{t.reference}{t.description ? ` · ${t.description}` : ''}</span>
                    {t.failure && <span className="block text-xs text-danger">{t.failure.reason}</span>}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-right"><Amount item={t} /></td>
                  <td className="px-4 py-3"><TxnStatusBadge status={t.status} /></td>
                </tr>))}
            </tbody>
          </table>
        </div>
      )}

      <nav className="mt-4 flex items-center justify-between text-sm" aria-label="Pages">
        <button disabled={page === 0 || state.loading} onClick={() => setCursors((c) => c.slice(0, -1))} className="rounded-md border border-rule px-4 py-2 disabled:opacity-50">← Newer</button>
        <span className="text-ink-soft">Page {page + 1}</span>
        <button disabled={!state.next || state.loading} onClick={() => setCursors((c) => [...c, state.next])} className="rounded-md border border-rule px-4 py-2 disabled:opacity-50">Older →</button>
      </nav>
    </div>
  );
}
