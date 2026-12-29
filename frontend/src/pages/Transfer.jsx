import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowRight, CheckCircle2, Loader2, XCircle } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import Field, { Button } from '../components/Field';
import { useAccounts } from '../hooks/useAccounts';
import { beneficiaryService, newIdempotencyKey, transferService } from '../services/api';
import { formatPaise, groupAccountNumber, parseRupeesToPaise } from '../utils/format';

const label = (a) => `${a.nickname || (a.type === 'SAVINGS' ? 'Savings' : 'Current')} · ${groupAccountNumber(a.accountNumber)}`;
const Row = ({ k, children }) => (<div className="flex justify-between gap-4 border-b border-rule py-3 last:border-0"><dt className="text-ink-soft">{k}</dt><dd className="num text-right font-medium">{children}</dd></div>);

export default function Transfer() {
  const { loading, accounts, error: loadError, refresh } = useAccounts(false);
  const [step, setStep] = useState('form'); // form | review | processing | success | failure | unknown
  const [searchParams] = useSearchParams();
  const [form, setForm] = useState({ fromId: '', to: searchParams.get('to') || '', amount: '', description: '' });   // ?to= comes from "Send money" on a saved recipient
  const [saved, setSaved] = useState([]);
  useEffect(() => { beneficiaryService.list().then(setSaved).catch(() => setSaved([])); }, []);   // a convenience only: the form works without it
  const [errors, setErrors] = useState({});
  const [recipient, setRecipient] = useState(null);
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState(null);
  const [message, setMessage] = useState('');
  const inFlight = useRef(false); // hard guard against double submission
  // One key per transfer ATTEMPT. It is reused when the user checks an uncertain result (so the server can never pay twice)
  // and replaced only after a definite outcome.
  const idemKey = useRef(null);

  const senders = accounts.filter((a) => a.status === 'ACTIVE');
  const from = senders.find((a) => a.id === (form.fromId || senders[0]?.id));
  const toNumber = form.to.replace(/\s/g, '');
  const amountPaise = parseRupeesToPaise(form.amount);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const goReview = async (e) => {
    e.preventDefault();
    const next = {};
    if (!from) next.fromId = 'Choose an account to send from';
    if (!/^\d{12}$/.test(toNumber)) next.to = 'Enter the 12-digit account number';
    else if (from && toNumber === from.accountNumber) next.to = 'Choose a different account. You cannot send to the one you are sending from';
    if (amountPaise === null || amountPaise <= 0) next.amount = 'Enter an amount like 2000 or 2000.50';
    else if (from && amountPaise > from.availableToTransfer) next.amount = `You can send up to ${formatPaise(from.availableToTransfer)} from this account`;
    setErrors(next);
    if (Object.keys(next).length) return;
    setChecking(true);
    try { setRecipient(await transferService.lookupRecipient(toNumber)); setStep('review'); }
    catch (err) { setErrors({ to: err.message }); }
    finally { setChecking(false); }
  };

  const confirm = async () => {
    if (inFlight.current) return;
    inFlight.current = true; setStep('processing'); setMessage('');
    idemKey.current ??= newIdempotencyKey();
    try {
      const data = await transferService.create({ fromAccountId: from.id, toAccountNumber: toNumber, amount: form.amount.trim(), description: form.description.trim() || undefined }, idemKey.current);
      idemKey.current = null; setResult(data); setStep('success'); refresh();
    } catch (err) {
      // No answer, or the server could not confirm: the money MAY have moved. Keep the key so "Check status" is safe.
      const uncertain = err.code === 'NETWORK_ERROR' || err.code === 'TRANSFER_STATUS_UNKNOWN' || err.code === 'REQUEST_IN_PROGRESS';
      if (!uncertain) idemKey.current = null;               // a definite answer: the next confirm is a NEW attempt
      setMessage(err.message); setStep(uncertain ? 'unknown' : 'failure'); refresh();
    } finally { inFlight.current = false; }
  };

  const reset = () => { idemKey.current = null; setStep('form'); setForm({ fromId: '', to: '', amount: '', description: '' }); setRecipient(null); setResult(null); setErrors({}); };

  if (loading) return <p className="text-ink-soft">Loading your accounts…</p>;
  return (
    <div className="mx-auto max-w-xl">
      <h1 className="text-2xl font-semibold tracking-tight">Transfer money</h1>
      <p className="mt-1 text-ink-soft">Send money to any Ledger Bank account.</p>
      {loadError && <p role="alert" className="mt-4 text-danger">{loadError}</p>}

      {step === 'form' && (senders.length === 0 ? (
        <div className="mt-6 rounded-lg border border-dashed border-rule p-8 text-center">
          <p className="font-medium">No active account to send from</p>
          <p className="mt-1 text-sm text-ink-soft">Open or unfreeze an account first.</p>
          <Link to="/accounts" className="mt-3 inline-block text-accent underline">Go to accounts</Link>
        </div>
      ) : (
        <form onSubmit={goReview} className="mt-6 space-y-4 rounded-lg border border-rule bg-surface p-6" noValidate>
          <div>
            <label htmlFor="from" className="mb-1 block text-sm font-medium">From</label>
            <select id="from" value={from?.id || ''} onChange={set('fromId')} className="w-full rounded-md border border-rule bg-surface px-3 py-2 text-sm">
              {senders.map((a) => <option key={a.id} value={a.id}>{label(a)}</option>)}
            </select>
            {from && <p className="num mt-1 text-xs text-ink-soft">Balance {formatPaise(from.balance)} · available to send {formatPaise(from.availableToTransfer)}</p>}
            {errors.fromId && <p role="alert" className="mt-1 text-xs text-danger">{errors.fromId}</p>}
          </div>
          {saved.some((b) => b.available) && (
            <div>
              <label htmlFor="saved" className="mb-1 block text-sm font-medium">Saved recipient (optional)</label>
              <select id="saved" value={saved.find((b) => b.accountNumber === toNumber)?.id || ''} onChange={(e) => { const b = saved.find((x) => x.id === e.target.value); setForm((f) => ({ ...f, to: b ? b.accountNumber : '' })); }} className="w-full rounded-md border border-rule bg-surface px-3 py-2 text-sm">
                <option value="">Type an account number instead</option>
                {saved.filter((b) => b.available).map((b) => <option key={b.id} value={b.id}>{b.nickname} · {b.holderName}</option>)}
              </select>
            </div>)}
          <Field label="Recipient account number" inputMode="numeric" autoComplete="off" value={form.to} onChange={set('to')} error={errors.to} placeholder="1234 5678 9012" />
          <Field label="Amount (₹)" inputMode="decimal" autoComplete="off" value={form.amount} onChange={set('amount')} error={errors.amount} placeholder="0.00" />
          <Field label="Description (optional)" value={form.description} maxLength={140} onChange={set('description')} />
          <Button type="submit" loading={checking}>Review transfer</Button>
        </form>
      ))}

      {step === 'review' && from && recipient && (
        <section className="mt-6 rounded-lg border border-rule bg-surface p-6" aria-label="Review transfer">
          <h2 className="font-semibold">Review and confirm</h2>
          <dl className="mt-2">
            <Row k="From">{label(from)}</Row>
            <Row k="To">{recipient.holderName} · {groupAccountNumber(recipient.accountNumber)}</Row>
            <Row k="Amount"><span className="text-xl">{formatPaise(amountPaise)}</span></Row>
            {form.description.trim() && <Row k="Description">{form.description.trim()}</Row>}
          </dl>
          <p className="mt-3 text-sm text-ink-soft">Transfers cannot be undone by you. Check the recipient's name before confirming.</p>
          <div className="mt-4 flex gap-2">
            <Button onClick={confirm}>Confirm transfer</Button>
            <button onClick={() => setStep('form')} className="rounded-md border border-rule px-4 py-2 text-sm">Edit</button>
          </div>
        </section>
      )}

      {step === 'processing' && (
        <section className="mt-6 flex items-center gap-3 rounded-lg border border-rule bg-surface p-6" role="status" aria-live="polite">
          <Loader2 className="animate-spin text-accent" /> <div><p className="font-medium">Processing your transfer…</p><p className="text-sm text-ink-soft">Please keep this page open. Do not resend.</p></div>
        </section>
      )}

      {step === 'success' && result && (
        <section className="mt-6 rounded-lg border border-accent bg-surface p-6" role="status">
          <p className="flex items-center gap-2 text-lg font-semibold"><CheckCircle2 className="text-accent" /> Transfer completed</p>
          <dl className="mt-3">
            <Row k="Amount sent">{formatPaise(result.transaction.amount)}</Row>
            <Row k="To">{recipient.holderName}</Row>
            <Row k="Reference">{result.transaction.reference}</Row>
            {result.fromBalanceAfter !== undefined && <Row k="New balance">{formatPaise(result.fromBalanceAfter)}</Row>}
          </dl>
          <button onClick={reset} className="mt-4 rounded-md bg-accent px-4 py-2 text-sm font-medium text-accent-ink">Make another transfer</button>
        </section>
      )}

      {step === 'failure' && (
        <section className="mt-6 rounded-lg border border-danger bg-surface p-6" role="alert">
          <p className="flex items-center gap-2 text-lg font-semibold"><XCircle className="text-danger" /> Transfer not completed</p>
          <p className="mt-2">{message}</p>
          <p className="mt-1 text-sm text-ink-soft">No money was moved.</p>
          <button onClick={() => setStep('form')} className="mt-4 rounded-md border border-rule px-4 py-2 text-sm">Back to the form</button>
        </section>
      )}

      {step === 'unknown' && (
        <section className="mt-6 rounded-lg border border-warn bg-surface p-6" role="alert">
          <p className="flex items-center gap-2 text-lg font-semibold"><AlertTriangle className="text-warn" /> We could not confirm this transfer</p>
          <p className="mt-2">{message}</p>
          <p className="mt-1 text-sm text-ink-soft">The money may or may not have moved. Press "Check status": it asks the bank about this exact transfer, and can never pay twice.</p>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Button onClick={confirm}>Check status</Button>
            <Link to="/accounts" className="inline-flex items-center gap-1 text-accent underline">View my accounts <ArrowRight size={14} /></Link>
            <button onClick={reset} className="text-sm text-ink-soft underline">Start a new transfer</button>
          </div>
        </section>
      )}
    </div>
  );
}
