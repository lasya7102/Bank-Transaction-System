import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import TxnStatusBadge from '../components/TxnStatusBadge';
import { historyService } from '../services/api';
import { formatDateTime, formatPaise, groupAccountNumber } from '../utils/format';

const Row = ({ k, children }) => (<div className="flex justify-between gap-4 border-b border-rule py-3 last:border-0"><dt className="text-ink-soft">{k}</dt><dd className="num text-right font-medium">{children}</dd></div>);

export default function TransactionDetail() {
  const { reference } = useParams();
  const [state, setState] = useState({ loading: true, txn: null, error: '' });
  useEffect(() => {
    historyService.detail(reference).then((txn) => setState({ loading: false, txn, error: '' })).catch((e) => setState({ loading: false, txn: null, error: e.message }));
  }, [reference]);
  const t = state.txn;

  return (
    <div className="mx-auto max-w-2xl">
      <Link to="/transactions" className="inline-flex items-center gap-1 text-sm text-ink-soft hover:text-ink"><ArrowLeft size={14} /> Transactions</Link>
      <h1 className="mt-2 text-2xl font-semibold tracking-tight">Transaction details</h1>
      {state.loading && <p className="mt-4 text-ink-soft">Loading…</p>}
      {state.error && <p role="alert" className="mt-4 text-danger">{state.error}</p>}
      {t && (
        <>
          <section className="mt-5 rounded-lg border border-rule bg-surface px-6">
            <dl>
              <Row k="Reference">{t.reference}</Row>
              <Row k="Status"><TxnStatusBadge status={t.status} /></Row>
              <Row k="Amount">{t.direction === 'CREDIT' ? '+' : t.direction === 'DEBIT' ? '−' : ''}{formatPaise(t.amount)}</Row>
              <Row k="Date">{formatDateTime(t.createdAt)}</Row>
              <Row k={t.direction === 'CREDIT' ? 'Into your account' : 'From your account'}>{groupAccountNumber(t.accountNumber)}</Row>
              <Row k={t.direction === 'CREDIT' ? 'Received from' : 'Sent to'}>{t.counterparty.holderName} · {groupAccountNumber(t.counterparty.accountNumber)}</Row>
              {t.description && <Row k="Description">{t.description}</Row>}
              {t.reversalOf && <Row k="Reverses">{t.reversalOf}</Row>}
              {t.reversedBy && <Row k="Reversed by">{t.reversedBy}</Row>}
              {t.failure && <Row k="Why it failed">{t.failure.reason}</Row>}
            </dl>
          </section>
          {t.ledgerEntries.length > 0 && (
            <section className="mt-6 rounded-lg border border-rule bg-surface p-6"><h2 className="font-semibold">Ledger entries on your accounts</h2>
              <ul className="mt-3 divide-y divide-rule text-sm">{t.ledgerEntries.map((e) => (
                <li key={e.seq + e.accountNumber} className="flex justify-between py-2"><span>{e.entryType === 'DEBIT' ? 'Debit' : 'Credit'} · {groupAccountNumber(e.accountNumber)}</span>
                  <span className="num">{formatPaise(e.amount)} <span className="text-ink-soft">→ balance {formatPaise(e.balanceAfter)}</span></span></li>))}</ul></section>)}
          {t.statusHistory.length > 0 && (
            <section className="mt-6 rounded-lg border border-rule bg-surface p-6"><h2 className="font-semibold">Timeline</h2>
              <ol className="mt-3 space-y-1 text-sm">{t.statusHistory.map((e, i) => <li key={i}>{formatDateTime(e.at)} · {e.from} → {e.to}</li>)}</ol></section>)}
        </>
      )}
    </div>
  );
}
