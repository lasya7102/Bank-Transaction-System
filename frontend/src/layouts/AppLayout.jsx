import { useEffect, useState } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { Menu } from 'lucide-react';
import Sidebar from '../components/Sidebar';
import { ToastProvider } from '../components/ui';

export default function AppLayout() {
  const [open, setOpen] = useState(false);
  const { pathname } = useLocation();
  useEffect(() => { setOpen(false); }, [pathname]);
  return (
    <ToastProvider>
      <div className="flex h-full flex-col md:flex-row">
        <header className="flex items-center gap-3 border-b border-rule bg-surface p-3 md:hidden">
          <button onClick={() => setOpen(!open)} aria-expanded={open} aria-label="Menu"><Menu size={22} /></button>
          <span className="font-semibold">Ledger Bank</span>
        </header>
        <div className={`${open ? 'flex' : 'hidden'} min-h-0 flex-1 overflow-y-auto md:flex md:flex-none`}><Sidebar /></div>
        <main className={`${open ? 'hidden md:block' : ''} min-h-0 min-w-0 flex-1 overflow-y-auto p-4 md:p-10`}><Outlet /></main>
      </div>
    </ToastProvider>
  );
}
