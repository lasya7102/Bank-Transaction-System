import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Pencil, Plus, Send, Trash2 } from 'lucide-react';
import Field, { Button } from '../components/Field';
import { useSubmit } from '../hooks/useForm';
import { beneficiaryService, transferService } from '../services/api';
import { groupAccountNumber } from '../utils/format';

function AddForm({ onAdded, onCancel }) {
  const [form, setForm] = useState({ accountNumber: '', nickname: '' });
  const [preview, setPreview] = useState(null);
  const digits = form.accountNumber.replace(/\s/g, '');
  const { submit, loading, error, fieldErrors } = useSubmit(async () => { await beneficiaryService.add(digits, form.nickname); await onAdded(); });

  useEffect(() => {          // as soon as 12 digits are typed, show WHO owns the account (masked) so a typo is caught before saving
    setPreview(null);
    if (!/^\d{12}$/.test(digits)) return undefined;
    let current = true;
    transferService.lookupRecipient(digits).then((r) => { if (current) setPreview({ ok: true, text: `${r.holderName} · ${r.accountType === 'SAVINGS' ? 'Savings' : 'Current'} account` }); })
      .catch((e) => { if (current) setPreview({ ok: false, text: e.message }); });
    return () => { current = false; };
  }, [digits]);

  return (
    <form onSubmit={submit} className="mb-6 max-w-md space-y-4 rounded-lg border border-rule bg-surface p-5" noValidate>
      <Field label="Account number" inputMode="numeric" autoComplete="off" value={form.accountNumber} onChange={(e) => setForm({ ...form, accountNumber: e.target.value })} error={fieldErrors.accountNumber} placeholder="1234 5678 9012" />
      {preview && <p role="status" className={`-mt-2 text-sm ${preview.ok ? 'text-accent' : 'text-danger'}`}>{preview.text}</p>}
      <Field label="Name for this recipient" value={form.nickname} maxLength={40} onChange={(e) => setForm({ ...form, nickname: e.target.value })} error={fieldErrors.nickname} placeholder="e.g. Ravi (rent)" />
      {error && !fieldErrors.accountNumber && !fieldErrors.nickname && <p role="alert" className="text-sm text-danger">{error}</p>}
      <div className="flex gap-2"><Button type="submit" loading={loading}>Save recipient</Button><button type="button" onClick={onCancel} className="rounded-md border border-rule px-4 py-2 text-sm">Cancel</button></div>
    </form>
  );
}

function Row({ b, onChanged }) {
  const [editing, setEditing] = useState(false); const [name, setName] = useState(b.nickname);
  const [confirm, setConfirm] = useState(false); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const run = async (fn) => { if (busy) return; setBusy(true); setError(''); try { await fn(); setEditing(false); setConfirm(false); await onChanged(); } catch (e) { setError(e.message); } finally { setBusy(false); } };
  return (
    <li className="py-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          {editing ? (
            <form onSubmit={(e) => { e.preventDefault(); run(() => beneficiaryService.rename(b.id, name)); }} className="flex items-center gap-2">
              <input aria-label="Recipient name" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} className="rounded-md border border-rule bg-surface px-2 py-1.5 text-sm" />
              <Button type="submit" loading={busy}>Save</Button><button type="button" onClick={() => { setEditing(false); setName(b.nickname); }} className="text-sm underline">Cancel</button>
            </form>
          ) : <p className="font-medium">{b.nickname}</p>}
          <p className="num text-sm text-ink-soft">{b.holderName} · {groupAccountNumber(b.accountNumber)}{!b.available && <span className="ml-2 text-danger">Account closed: cannot receive money</span>}</p>
        </div>
        <div className="flex items-center gap-1">
          {b.available && <Link to={`/transfer?to=${b.accountNumber}`} className="inline-flex items-center gap-1 rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-ink"><Send size={14} /> Send money</Link>}
          <button onClick={() => setEditing(true)} aria-label={`Rename ${b.nickname}`} className="rounded-md p-2 text-ink-soft hover:bg-paper"><Pencil size={16} /></button>
          {!confirm ? <button onClick={() => setConfirm(true)} aria-label={`Delete ${b.nickname}`} className="rounded-md p-2 text-ink-soft hover:bg-paper"><Trash2 size={16} /></button>
            : <span className="flex items-center gap-2 text-sm">Remove?<button onClick={() => run(() => beneficiaryService.remove(b.id))} disabled={busy} className="text-danger underline">Yes</button><button onClick={() => setConfirm(false)} className="underline">No</button></span>}
        </div>
      </div>
      {error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
    </li>
  );
}

export default function Beneficiaries() {
  const [state, setState] = useState({ loading: true, items: [], error: '' });
  const [adding, setAdding] = useState(false);
  const load = useCallback(() => beneficiaryService.list().then((items) => setState({ loading: false, items, error: '' })).catch((e) => setState({ loading: false, items: [], error: e.message })), []);
  useEffect(() => { load(); }, [load]);
  return (
    <div className="mx-auto max-w-2xl">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-2xl font-semibold tracking-tight">Saved recipients</h1><p className="mt-1 text-ink-soft">People you pay often. Saving a recipient is only a shortcut: it never moves or authorises money.</p></div>
        {!adding && <button onClick={() => setAdding(true)} className="inline-flex items-center gap-2 rounded-md bg-accent px-4 py-2 text-sm font-medium text-accent-ink"><Plus size={16} /> Add recipient</button>}
      </div>
      <div className="mt-6">
        {adding && <AddForm onCancel={() => setAdding(false)} onAdded={async () => { setAdding(false); await load(); }} />}
        {state.error && <p role="alert" className="text-danger">{state.error}</p>}
        {state.loading ? <p className="text-ink-soft">Loading…</p> : state.items.length === 0 ? (
          <div className="rounded-lg border border-dashed border-rule p-10 text-center"><p className="font-medium">No saved recipients yet</p><p className="mt-1 text-sm text-ink-soft">Add someone to pay them in two taps next time.</p></div>
        ) : <ul className="divide-y divide-rule rounded-lg border border-rule bg-surface px-5">{state.items.map((b) => <Row key={b.id} b={b} onChanged={load} />)}</ul>}
      </div>
    </div>
  );
}
