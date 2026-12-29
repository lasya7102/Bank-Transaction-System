import { NavLink, useNavigate } from 'react-router-dom';
import { Activity, ArrowLeftRight, Bell, Landmark, LogOut, Receipt, UserCog, Users, Wallet } from 'lucide-react';
import ThemeToggle from './ThemeToggle';
import { useAuth } from '../context/AuthContext';
import { useUnreadCount } from '../hooks/useUnreadCount';

// Only pages that exist are listed. Each phase adds its links (Accounts, Transfer, History...).
const links = [
  { to: '/dashboard', label: 'Dashboard', icon: Activity },
  { to: '/admin', label: 'Admin', icon: UserCog, admin: true },
  { to: '/accounts', label: 'Accounts', icon: Wallet },
  { to: '/transfer', label: 'Transfer money', icon: ArrowLeftRight },
  { to: '/transactions', label: 'Transactions', icon: Receipt },
  { to: '/beneficiaries', label: 'Saved recipients', icon: Users },
  { to: '/notifications', label: 'Notifications', icon: Bell, badge: true },
  { to: '/', label: 'System status', icon: Activity },
  { to: '/profile', label: 'Profile and security', icon: UserCog },
];

export default function Sidebar() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const unread = useUnreadCount();
  const signOut = async () => { try { await logout(); } finally { navigate('/login', { replace: true }); } };

  return (
    <aside className="flex h-full w-60 shrink-0 flex-col border-r border-rule bg-surface">
      <div className="hidden items-center gap-2 border-b border-rule px-5 py-5 md:flex">
        <Landmark className="text-accent" size={22} />
        <span className="text-lg font-semibold tracking-tight">Ledger Bank</span>
      </div>
      <nav className="flex-1 p-3" aria-label="Main">
        {links.filter((l) => !l.admin || user?.role === 'ADMIN').map(({ to, label, icon: Icon, badge }) => (
          <NavLink key={to} to={to} end
            className={({ isActive }) =>
              `flex items-center gap-2 rounded-md px-3 py-2 text-sm transition-colors ${
                isActive ? 'bg-paper font-medium text-ink' : 'text-ink-soft hover:bg-paper hover:text-ink'}`}>
            <Icon size={18} /> {label}
            {badge && unread > 0 && <span className="ml-auto rounded-full bg-accent px-2 py-0.5 text-xs font-semibold text-accent-ink" aria-label={`${unread} unread`}>{unread > 99 ? '99+' : unread}</span>}
          </NavLink>
        ))}
      </nav>
      <div className="space-y-1 border-t border-rule p-3">
        <div className="px-3 pb-2"><p className="truncate text-sm font-medium">{user?.name}</p><p className="truncate text-xs text-ink-soft">{user?.email}</p></div>
        <ThemeToggle />
        <button onClick={signOut} className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm text-ink-soft transition-colors hover:bg-paper hover:text-ink">
          <LogOut size={18} /> Log out
        </button>
      </div>
    </aside>
  );
}
