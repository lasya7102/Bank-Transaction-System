import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, Download } from 'lucide-react';
import Field, { Button } from '../components/Field';
import { historyService } from '../services/api';
import { formatDate, formatDateTime, formatPaise, groupAccountNumber, istDay } from '../utils/format';

export default function Statement() {
  const { id } = useParams();
  const [range, setRange] = useState({ from: istDay(29), to: istDay(0) });   // default: the last 30 days
  const [applied, setApplied] = useState(range);
  const [state, setState] = useState({ loading: true, data: null, error: '' });

  useEffect(() => {
    setState((s) => ({ ...s, loading: true, error: '' }));
    historyService.statement(id, applied.from, applied.to)
      .then((data) => setState({ loading: false, data, error: '' }))
      .catch((e) => setState({ loading: false, data: null, error: e.message }));
  }, [id, applied]);

  const s = state.data;
  const valid = range.from && range.to && range.from <= range.to;
  return (
    <div className="mx-auto max-w-4xl">
      <Link to="/accounts" className="inline-flex items-center gap-1 text-sm text-ink-soft hover:text-ink"><ArrowLeft size={14} /> Accounts</Link>
      <h1 className="mt-2 text-2xl font-semibold tracking-tight">Account statement</h1>
      <p className="mt-1 text-ink-soft">Built from the bank's ledger. Dates are India time.</p>

      <form onSubmit={(e) => { e.preventDefault(); if (valid) setApplied(range); }} className="mt-5 flex flex-wrap items-end gap-3 rounded-lg border border-rule bg-surface p-4">
        <Field label="From" type="date" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} />
        <Field label="To" type="date" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} />
        <Button type="submit" disabled={!valid} loading={state.loading}>Show statement</Button>
        {!valid && <p role="alert" className="text-sm text-danger">Choose a start date that is on or before the end date.</p>}
      </form>

      {state.error && <p role="alert" className="mt-4 text-danger">{state.error}</p>}
      {s && (
        <>
          <section className="mt-6 grid gap-3 rounded-lg border border-rule bg-surface p-5 sm:grid-cols-4" aria-label="Summary">
            {[['Opening balance', s.openingBalance], ['Total credits', s.totalCredits], ['Total debits', s.totalDebits], ['Closing balance', s.closingBalance]].map(([k, v]) => (
              <div key={k}><p className="text-xs text-ink-soft">{k}</p><p className="num text-lg font-semibold">{formatPaise(v)}</p></div>))}
          </section>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <p className="num text-sm text-ink-soft">Account {groupAccountNumber(s.account.accountNumber)} · {formatDate(applied.from)} to {formatDate(applied.to)} · {s.entryCount} entries</p>
            <div className="flex gap-2">
              <a href={historyService.statementUrl(id, applied.from, applied.to, 'pdf')} download className="inline-flex items-center gap-2 rounded-md bg-accent px-3 py-2 text-sm font-medium text-accent-ink"><Download size={16} /> PDF</a>
              <a href={historyService.statementUrl(id, applied.from, applied.to, 'csv')} download className="inline-flex items-center gap-2 rounded-md border border-rule px-3 py-2 text-sm"><Download size={16} /> CSV</a>
            </div>
          </div>
          {s.entries.length === 0 ? <p className="mt-4 rounded-lg border border-dashed border-rule p-8 text-center text-ink-soft">No transactions in this period.</p> : (
            <div className="mt-3 overflow-x-auto rounded-lg border border-rule bg-surface">
              <table className="w-full text-sm">
                <thead className="border-b border-rule text-left text-ink-soft"><tr><th className="px-4 py-3 font-medium">Date</th><th className="px-4 py-3 font-medium">Details</th>
                  <th className="px-4 py-3 text-right font-medium">Debit</th><th className="px-4 py-3 text-right font-medium">Credit</th><th className="px-4 py-3 text-right font-medium">Balance</th></tr></thead>
                <tbody className="divide-y divide-rule">{s.entries.map((e) => (
                  <tr key={e.seq}><td className="whitespace-nowrap px-4 py-3">{formatDateTime(e.date)}</td>
                    <td className="px-4 py-3">{e.entryType === 'DEBIT' ? 'To' : 'From'} <span className="num">{e.counterpartyAccountNumber ? groupAccountNumber(e.counterpartyAccountNumber) : ''}</span>
                      <span className="num block text-xs text-ink-soft">{e.reference}{e.description ? ` · ${e.description}` : ''}</span></td>
                    <td className="num px-4 py-3 text-right">{e.entryType === 'DEBIT' ? formatPaise(e.amount) : ''}</td>
                    <td className="num px-4 py-3 text-right text-accent">{e.entryType === 'CREDIT' ? formatPaise(e.amount) : ''}</td>
                    <td className="num px-4 py-3 text-right">{formatPaise(e.balanceAfter)}</td></tr>))}</tbody>
              </table>
            </div>)}
        </>
      )}
    </div>
  );
}
