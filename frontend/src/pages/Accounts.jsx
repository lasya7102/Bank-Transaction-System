import { useState } from 'react';
import { Plus } from 'lucide-react';
import AccountCard from '../components/AccountCard';
import Field, { Button } from '../components/Field';
import { useAccounts } from '../hooks/useAccounts';
import { useSubmit } from '../hooks/useForm';
import { accountService } from '../services/api';

function OpenAccountForm({ onCreated, onCancel }) {
  const [form, setForm] = useState({ type: 'SAVINGS', nickname: '' });
  const { submit, loading, error, fieldErrors } = useSubmit(async () => {
    await accountService.create({ type: form.type, ...(form.nickname.trim() && { nickname: form.nickname.trim() }) });
    await onCreated();
  });
  return (
    <form onSubmit={submit} className="mb-6 max-w-md space-y-4 rounded-lg border border-rule bg-surface p-5" noValidate>
      <fieldset>
        <legend className="mb-2 text-sm font-medium">Account type</legend>
        <div className="flex gap-3">
          {[['SAVINGS', 'Savings', 'Keeps a minimum balance of ₹100'], ['CURRENT', 'Current', 'No minimum balance']].map(([value, label, note]) => (
            <label key={value} className={`flex-1 cursor-pointer rounded-md border p-3 text-sm ${form.type === value ? 'border-accent' : 'border-rule'}`}>
              <input type="radio" name="type" className="sr-only" checked={form.type === value} onChange={() => setForm({ ...form, type: value })} />
              <span className="block font-medium">{label}</span><span className="text-ink-soft">{note}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <Field label="Nickname (optional)" value={form.nickname} maxLength={40} onChange={(e) => setForm({ ...form, nickname: e.target.value })} error={fieldErrors.nickname} />
      {error && !fieldErrors.nickname && <p role="alert" className="text-sm text-danger">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" loading={loading}>Open account</Button>
        <button type="button" onClick={onCancel} className="rounded-md border border-rule px-4 py-2 text-sm">Cancel</button>
      </div>
    </form>
  );
}

export default function Accounts() {
  const [showClosed, setShowClosed] = useState(false);
  const [opening, setOpening] = useState(false);
  const { loading, accounts, error, refresh } = useAccounts(showClosed);

  return (
    <div className="mx-auto max-w-4xl">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Accounts</h1>
          <p className="mt-1 text-ink-soft">Your bank accounts and their current status.</p>
        </div>
        {!opening && (
          <button onClick={() => setOpening(true)} className="inline-flex items-center gap-2 rounded-md bg-accent px-4 py-2 text-sm font-medium text-accent-ink">
            <Plus size={16} /> Open an account
          </button>
        )}
      </div>

      <div className="mt-6">
        {opening && <OpenAccountForm onCancel={() => setOpening(false)} onCreated={async () => { setOpening(false); await refresh(); }} />}
        {error && <p role="alert" className="mb-4 text-danger">{error}</p>}
        {loading ? <p className="text-ink-soft">Loading your accounts…</p> : accounts.length === 0 ? (
          <div className="rounded-lg border border-dashed border-rule p-10 text-center">
            <p className="font-medium">You have no accounts yet</p>
            <p className="mt-1 text-sm text-ink-soft">Open a savings or current account to get started.</p>
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {accounts.map((a) => <AccountCard key={a.id} account={a} siblings={accounts.filter((x) => x.id !== a.id && x.status === 'ACTIVE')} onChanged={refresh} />)}
          </div>
        )}
        <label className="mt-6 flex items-center gap-2 text-sm text-ink-soft">
          <input type="checkbox" checked={showClosed} onChange={(e) => setShowClosed(e.target.checked)} /> Show closed accounts
        </label>
      </div>
    </div>
  );
}
