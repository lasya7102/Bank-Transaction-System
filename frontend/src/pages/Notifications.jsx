import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, ArrowDownLeft, ArrowUpRight, Bell, CheckCheck, Lock, ShieldAlert, Snowflake } from 'lucide-react';
import { notificationService } from '../services/api';
import { formatDateTime } from '../utils/format';

const ICONS = {
  TRANSFER_COMPLETED: ArrowUpRight, MONEY_DEBITED: ArrowUpRight, MONEY_CREDITED: ArrowDownLeft, TRANSFER_FAILED: AlertTriangle,
  ACCOUNT_FROZEN: Snowflake, ACCOUNT_UNFROZEN: Snowflake, LOGIN_NEW_DEVICE: ShieldAlert, ACCOUNT_LOCKED: Lock, PASSWORD_CHANGED: ShieldAlert, SESSION_COMPROMISED: ShieldAlert,
};
const URGENT = new Set(['TRANSFER_FAILED', 'LOGIN_NEW_DEVICE', 'ACCOUNT_LOCKED', 'SESSION_COMPROMISED', 'ACCOUNT_FROZEN']);
const changed = () => window.dispatchEvent(new Event('lb-notifications-changed'));   // tells the sidebar badge to refresh

export default function Notifications() {
  const [state, setState] = useState({ loading: true, items: [], next: null, unreadCount: 0, error: '' });
  const [unreadOnly, setUnreadOnly] = useState(false);

  const load = useCallback(async (before) => {
    try {
      const d = await notificationService.list({ before, unread: unreadOnly });
      setState((s) => ({ loading: false, error: '', items: before ? [...s.items, ...d.items] : d.items, next: d.nextBefore, unreadCount: d.unreadCount }));
    } catch (e) { setState((s) => ({ ...s, loading: false, error: e.message })); }
  }, [unreadOnly]);
  useEffect(() => { setState((s) => ({ ...s, loading: true })); load(); }, [load]);

  const open = async (n) => {
    if (n.read) return;
    setState((s) => ({ ...s, items: s.items.map((x) => (x.id === n.id ? { ...x, read: true } : x)), unreadCount: Math.max(0, s.unreadCount - 1) }));   // optimistic
    try { await notificationService.markRead(n.id); changed(); } catch { load(); }
  };
  const readAll = async () => { await notificationService.markAllRead().catch(() => {}); await load(); changed(); };

  return (
    <div className="mx-auto max-w-2xl">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-2xl font-semibold tracking-tight">Notifications</h1><p className="mt-1 text-ink-soft">{state.unreadCount ? `${state.unreadCount} unread` : 'You are all caught up'}</p></div>
        <div className="flex items-center gap-3 text-sm">
          <label className="flex items-center gap-2"><input type="checkbox" checked={unreadOnly} onChange={(e) => setUnreadOnly(e.target.checked)} /> Unread only</label>
          <button onClick={readAll} disabled={!state.unreadCount} className="inline-flex items-center gap-1 rounded-md border border-rule px-3 py-1.5 disabled:opacity-50"><CheckCheck size={14} /> Mark all read</button>
        </div>
      </div>
      {state.error && <p role="alert" className="mt-4 text-danger">{state.error}</p>}
      {state.loading ? <p className="mt-6 text-ink-soft">Loading…</p> : state.items.length === 0 ? (
        <div className="mt-6 rounded-lg border border-dashed border-rule p-10 text-center"><Bell className="mx-auto text-ink-soft" /><p className="mt-2 font-medium">{unreadOnly ? 'No unread notifications' : 'Nothing here yet'}</p><p className="mt-1 text-sm text-ink-soft">Transfers, account changes and security alerts appear here.</p></div>
      ) : (
        <ul className="mt-5 divide-y divide-rule rounded-lg border border-rule bg-surface">
          {state.items.map((n) => { const Icon = ICONS[n.kind] || Bell; return (
            <li key={n.id}><button onClick={() => open(n)} className={`flex w-full items-start gap-3 px-4 py-4 text-left ${n.read ? '' : 'bg-paper'}`} aria-label={`${n.read ? '' : 'Unread: '}${n.title}`}>
              <Icon size={18} className={`mt-0.5 shrink-0 ${URGENT.has(n.kind) ? 'text-warn' : 'text-accent'}`} />
              <span className="min-w-0 flex-1"><span className="flex items-center gap-2"><span className={n.read ? 'font-normal' : 'font-semibold'}>{n.title}</span>{!n.read && <span className="rounded-full bg-accent px-1.5 text-[10px] font-semibold text-accent-ink">NEW</span>}</span>
                <span className="mt-0.5 block text-sm text-ink-soft">{n.message}</span><span className="mt-1 block text-xs text-ink-soft">{formatDateTime(n.createdAt)}</span></span>
            </button></li>); })}
        </ul>)}
      {state.next && <button onClick={() => load(state.next)} className="mt-4 rounded-md border border-rule px-4 py-2 text-sm">Load older</button>}
    </div>
  );
}
