import { Landmark } from 'lucide-react';

export default function AuthLayout({ title, subtitle, children }) {
  return (
    <div className="flex min-h-full items-center justify-center p-6">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center gap-2"><Landmark className="text-accent" /><span className="text-lg font-semibold">Ledger Bank</span></div>
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        <p className="mb-6 mt-1 text-sm text-ink-soft">{subtitle}</p>
        <div className="rounded-lg border border-rule bg-surface p-6">{children}</div>
      </div>
    </div>
  );
}
