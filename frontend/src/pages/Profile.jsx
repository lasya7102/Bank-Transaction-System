import { useCallback, useEffect, useState } from 'react';
import { MonitorSmartphone } from 'lucide-react';
import Field, { Button } from '../components/Field';
import { useAuth } from '../context/AuthContext';
import { useSubmit } from '../hooks/useForm';
import { userService } from '../services/api';

const when = (d) => new Date(d).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
const Card = ({ title, children }) => (
  <section className="mt-6 rounded-lg border border-rule bg-surface p-6"><h2 className="mb-4 font-semibold">{title}</h2>{children}</section>
);

function ProfileForm() {
  const { user, setUser } = useAuth();
  const [form, setForm] = useState({ name: user.name, phone: user.phone || '' });
  const [saved, setSaved] = useState(false);
  const { submit, loading, error, fieldErrors } = useSubmit(async () => {
    setUser(await userService.update({ name: form.name, phone: form.phone || null }));
    setSaved(true);
  });
  return (
    <Card title="Profile">
      <form onSubmit={(e) => { setSaved(false); submit(e); }} className="max-w-sm space-y-4" noValidate>
        <Field label="Full name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} error={fieldErrors.name} />
        <Field label="Email" value={user.email} disabled hint="Email cannot be changed." readOnly />
        <Field label="Phone" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} error={fieldErrors.phone} placeholder="+919876543210" />
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        {saved && <p role="status" className="text-sm text-accent">Profile saved.</p>}
        <Button type="submit" loading={loading}>Save changes</Button>
      </form>
    </Card>
  );
}

function PasswordForm() {
  const empty = { currentPassword: '', newPassword: '' };
  const [form, setForm] = useState(empty);
  const [done, setDone] = useState(false);
  const { submit, loading, error, fieldErrors } = useSubmit(async () => {
    await userService.changePassword(form); setForm(empty); setDone(true);
  });
  return (
    <Card title="Change password">
      <form onSubmit={(e) => { setDone(false); submit(e); }} className="max-w-sm space-y-4" noValidate>
        <Field label="Current password" type="password" autoComplete="current-password" value={form.currentPassword} onChange={(e) => setForm({ ...form, currentPassword: e.target.value })} />
        <Field label="New password" type="password" autoComplete="new-password" value={form.newPassword} onChange={(e) => setForm({ ...form, newPassword: e.target.value })} error={fieldErrors.newPassword} />
        {error && !fieldErrors.newPassword && <p role="alert" className="text-sm text-danger">{error}</p>}
        {done && <p role="status" className="text-sm text-accent">Password changed. Your other devices were signed out.</p>}
        <Button type="submit" loading={loading}>Change password</Button>
      </form>
    </Card>
  );
}

function Sessions() {
  const [sessions, setSessions] = useState(null);
  const [error, setError] = useState('');
  const load = useCallback(() => userService.sessions().then(setSessions).catch((e) => setError(e.message)), []);
  useEffect(() => { load(); }, [load]);
  const revoke = async (id) => { try { await userService.revokeSession(id); await load(); } catch (e) { setError(e.message); } };

  return (
    <Card title="Active sessions">
      {error && <p role="alert" className="mb-2 text-sm text-danger">{error}</p>}
      {!sessions ? <p className="text-sm text-ink-soft">Loading…</p> : (
        <ul className="divide-y divide-rule">
          {sessions.map((s) => (
            <li key={s.id} className="flex items-center justify-between gap-4 py-3">
              <div className="flex min-w-0 items-start gap-3">
                <MonitorSmartphone size={18} className="mt-0.5 shrink-0 text-ink-soft" />
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{s.userAgent || 'Unknown device'}{s.current && <span className="ml-2 text-accent">This device</span>}</p>
                  <p className="text-xs text-ink-soft">{s.ip} · last active {when(s.lastUsedAt)}</p>
                </div>
              </div>
              {!s.current && <button onClick={() => revoke(s.id)} className="shrink-0 text-sm text-danger underline">Sign out</button>}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function LoginHistory() {
  const [rows, setRows] = useState(null);
  useEffect(() => { userService.loginHistory().then(setRows).catch(() => setRows([])); }, []);
  return (
    <Card title="Recent sign-in activity">
      {!rows ? <p className="text-sm text-ink-soft">Loading…</p> : rows.length === 0
        ? <p className="text-sm text-ink-soft">No sign-in activity yet.</p>
        : <ul className="divide-y divide-rule text-sm">{rows.map((r, i) => (
            <li key={i} className="py-2">{when(r.createdAt)} · {r.success ? 'Signed in' : r.reason === 'ACCOUNT_LOCKED' ? 'Blocked, account locked' : 'Wrong password'} · {r.ip}</li>))}</ul>}
    </Card>
  );
}

export default function Profile() {
  return (
    <div className="mx-auto max-w-2xl">
      <h1 className="text-2xl font-semibold tracking-tight">Profile and security</h1>
      <p className="mt-1 text-ink-soft">Manage your details, password and signed-in devices.</p>
      <ProfileForm /><PasswordForm /><Sessions /><LoginHistory />
    </div>
  );
}
