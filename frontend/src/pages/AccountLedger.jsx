import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import { ledgerService } from '../services/api';
import { formatPaise, groupAccountNumber } from '../utils/format';

const when = (d) => new Date(d).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

export default function AccountLedger() {
  const { id } = useParams();
  const [type, setType] = useState('');
  const [state, setState] = useState({ loading: true, entries: [], next: null, accountNumber: '', error: '' });

  const load = useCallback(async (beforeSeq) => {
    try {
      const data = await ledgerService.list(id, { beforeSeq, type: type || undefined });
      setState((s) => ({ loading: false, error: '', accountNumber: data.accountNumber, next: data.nextBeforeSeq,
        entries: beforeSeq ? [...s.entries, ...data.entries] : data.entries }));
    } catch (e) { setState((s) => ({ ...s, loading: false, error: e.message })); }
  }, [id, type]);

  useEffect(() => { setState((s) => ({ ...s, loading: true })); load(); }, [load]);

  return (
    <div className="mx-auto max-w-3xl">
      <Link to="/accounts" className="inline-flex items-center gap-1 text-sm text-ink-soft hover:text-ink"><ArrowLeft size={14} /> Accounts</Link>
      <h1 className="mt-2 text-2xl font-semibold tracking-tight">Ledger</h1>
      <p className="num mt-1 text-ink-soft">{state.accountNumber && `Account ${groupAccountNumber(state.accountNumber)} · `}every debit and credit, newest first. Entries can never be edited.</p>

      <div className="mt-4 flex gap-2" role="group" aria-label="Filter entries">
        {[['', 'All'], ['DEBIT', 'Debits'], ['CREDIT', 'Credits']].map(([v, l]) => (
          <button key={v} onClick={() => setType(v)} aria-pressed={type === v}
            className={`rounded-md border px-3 py-1.5 text-sm ${type === v ? 'border-accent text-accent' : 'border-rule text-ink-soft'}`}>{l}</button>
        ))}
      </div>

      {state.error && <p role="alert" className="mt-4 text-danger">{state.error}</p>}
      {state.loading ? <p className="mt-6 text-ink-soft">Loading the ledger…</p> : state.entries.length === 0 ? (
        <div className="mt-6 rounded-lg border border-dashed border-rule p-10 text-center">
          <p className="font-medium">No ledger entries yet</p>
          <p className="mt-1 text-sm text-ink-soft">Entries appear here after the first transfer in or out.</p>
        </div>
      ) : (
        <div className="mt-4 overflow-x-auto rounded-lg border border-rule bg-surface">
          <table className="w-full text-sm">
            <thead className="border-b border-rule text-left text-ink-soft">
              <tr><th className="px-4 py-3 font-medium">#</th><th className="px-4 py-3 font-medium">When</th><th className="px-4 py-3 font-medium">Type</th>
                <th className="px-4 py-3 text-right font-medium">Amount</th><th className="px-4 py-3 text-right font-medium">Balance after</th><th className="px-4 py-3 font-medium">Reference</th></tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {state.entries.map((e) => (
                <tr key={e.id}>
                  <td className="num px-4 py-3 text-ink-soft">{e.seq}</td>
                  <td className="px-4 py-3">{when(e.createdAt)}</td>
                  <td className="px-4 py-3">{e.entryType === 'CREDIT' ? 'Credit' : 'Debit'}{e.counterpartyAccountNumber && <span className="num block text-xs text-ink-soft">{e.entryType === 'CREDIT' ? 'from' : 'to'} {groupAccountNumber(e.counterpartyAccountNumber)}</span>}</td>
                  <td className={`num px-4 py-3 text-right font-medium ${e.entryType === 'CREDIT' ? 'text-accent' : ''}`}>{e.entryType === 'CREDIT' ? '+' : '−'}{formatPaise(e.amount)}</td>
                  <td className="num px-4 py-3 text-right">{formatPaise(e.balanceAfter)}</td>
                  <td className="num px-4 py-3 text-xs text-ink-soft">{e.reference}</td>
                </tr>))}
            </tbody>
          </table>
        </div>
      )}
      {state.next && <button onClick={() => load(state.next)} className="mt-4 rounded-md border border-rule px-4 py-2 text-sm">Load older entries</button>}
    </div>
  );
}
