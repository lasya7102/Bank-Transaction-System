import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { accountService, newIdempotencyKey } from '../services/api';
import { formatPaise } from '../utils/format';
import StatusBadge from './StatusBadge';

const groupNumber = (n) => n.replace(/(\d{4})(?=\d)/g, '$1 ');

export default function AccountCard({ account, siblings = [], onChanged }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmClose, setConfirmClose] = useState(false);
  const [destId, setDestId] = useState('');
  const sweepKey = useRef(null); // reused if the first click got no answer; cleared after a definite outcome
  const hasMoney = account.balance > 0;
  const dest = siblings.find((s) => s.id === (destId || siblings[0]?.id));
  const closed = account.status === 'CLOSED';

  const run = async (fn) => {
    if (busy) return; // one action at a time: no double submits
    setBusy(true); setError('');
    try { await fn(); setConfirmClose(false); await onChanged(); }
    catch (e) { setError(e.message); }
    finally { setBusy(false); }
  };

  const btn = 'rounded-md border border-rule px-3 py-1.5 text-sm hover:bg-paper disabled:opacity-60';
  return (
    <article className={`rounded-lg border border-rule bg-surface p-5 ${closed ? 'opacity-70' : ''}`}>
      <header className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate font-medium">{account.nickname || (account.type === 'SAVINGS' ? 'Savings account' : 'Current account')}</p>
          <p className="num text-sm text-ink-soft">{account.type === 'SAVINGS' ? 'Savings' : 'Current'} · {groupNumber(account.accountNumber)}</p>
        </div>
        <StatusBadge status={account.status} />
      </header>

      <p className="num mt-5 text-3xl font-semibold tracking-tight">{formatPaise(account.balance)}</p>
      <p className="num mt-1 text-sm text-ink-soft">
        Available to transfer {formatPaise(account.availableToTransfer)}
        {account.minimumBalance > 0 && <> · minimum balance {formatPaise(account.minimumBalance)}</>}
      </p>

      {account.status === 'FROZEN' && (
        <p className="mt-3 text-sm text-warn">
          {account.frozenBy === 'ADMIN' ? 'Frozen by the bank. Contact support to unfreeze.' : 'Frozen. Transfers out are blocked.'}
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-4 text-sm">
        <Link to={`/accounts/${account.id}/ledger`} className="text-accent underline">View ledger</Link>
        <Link to={`/accounts/${account.id}/statement`} className="text-accent underline">Statement</Link>
        <Link to={`/transactions?accountId=${account.id}`} className="text-accent underline">Transactions</Link>
      </div>
      {error && <p role="alert" className="mt-3 text-sm text-danger">{error}</p>}

      {!closed && (
        <footer className="mt-4 flex flex-wrap items-center gap-2 border-t border-rule pt-4">
          {account.status === 'ACTIVE' && <button className={btn} disabled={busy} onClick={() => run(() => accountService.freeze(account.id))}>Freeze</button>}
          {account.status === 'FROZEN' && account.frozenBy !== 'ADMIN' && <button className={btn} disabled={busy} onClick={() => run(() => accountService.unfreeze(account.id))}>Unfreeze</button>}
          {!confirmClose
            ? <button className={`${btn} text-danger`} disabled={busy || account.status === 'FROZEN'} title={account.status === 'FROZEN' ? 'Unfreeze first' : undefined} onClick={() => setConfirmClose(true)}>
                {hasMoney ? 'Move funds & close' : 'Close account'}
              </button>
            : hasMoney
              ? (siblings.length === 0
                ? <span className="text-sm text-ink-soft">To close this account, open another active account to receive the {formatPaise(account.balance)} balance. <button className="underline" onClick={() => setConfirmClose(false)}>Cancel</button></span>
                : (
                  <span className="flex flex-wrap items-center gap-2 text-sm" role="group" aria-label="Move funds and close this account">
                    Move {formatPaise(account.balance)} to
                    <select value={dest?.id || ''} onChange={(e) => setDestId(e.target.value)} className="rounded-md border border-rule bg-surface px-2 py-1.5">
                      {siblings.map((s) => <option key={s.id} value={s.id}>{s.nickname || s.type} · {s.accountNumber.slice(-4)}</option>)}
                    </select>
                    and close?
                    <button className={`${btn} border-danger text-danger`} disabled={busy} onClick={() => run(async () => { sweepKey.current ??= newIdempotencyKey(); try { await accountService.closeAndSweep(account.id, dest.id, sweepKey.current); sweepKey.current = null; } catch (e) { if (e.code !== 'NETWORK_ERROR') sweepKey.current = null; throw e; } })}>{busy ? 'Working…' : 'Yes, move and close'}</button>
                    <button className={btn} disabled={busy} onClick={() => setConfirmClose(false)}>Cancel</button>
                  </span>))
              : (
                <span className="flex items-center gap-2 text-sm" role="group" aria-label="Confirm closing this account">
                  Close permanently?
                  <button className={`${btn} border-danger text-danger`} disabled={busy} onClick={() => run(() => accountService.close(account.id))}>{busy ? 'Closing…' : 'Yes, close'}</button>
                  <button className={btn} disabled={busy} onClick={() => setConfirmClose(false)}>Cancel</button>
                </span>)}
        </footer>
      )}
    </article>
  );
}
