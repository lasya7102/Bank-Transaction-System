import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

export function Skeleton({ rows = 3 }) {
  return <div role="status" aria-label="Loading" className="space-y-3">{Array.from({ length: rows }, (_, i) => <div key={i} className="h-10 animate-pulse bg-rule" />)}</div>;
}

// Native <dialog>: focus trapping and the Escape key come with the browser.
export function ConfirmDialog({ title, children, confirmLabel, onConfirm, onCancel }) {
  const ref = useRef(null);
  useEffect(() => { ref.current.showModal(); }, []);
  return (
    <dialog ref={ref} onClose={onCancel} aria-labelledby="confirm-title" className="m-auto w-[min(24rem,92vw)] border border-rule bg-surface p-5 text-ink backdrop:bg-black/50">
      <h2 id="confirm-title" className="font-semibold">{title}</h2>
      <div className="my-3 text-ink-soft">{children}</div>
      <div className="flex justify-end gap-3">
        <button autoFocus onClick={onCancel} className="border border-rule px-3 py-1">Cancel</button>
        <button onClick={onConfirm} className="bg-accent px-3 py-1 text-accent-ink">{confirmLabel}</button>
      </div>
    </dialog>
  );
}

const ToastContext = createContext(() => {});
export const useToast = () => useContext(ToastContext);
export function ToastProvider({ children }) {
  const [message, setMessage] = useState('');
  const timer = useRef();
  const show = useCallback((text) => { clearTimeout(timer.current); setMessage(text); timer.current = setTimeout(() => setMessage(''), 4000); }, []);
  return (
    <ToastContext.Provider value={show}>
      {children}
      <div aria-live="polite" className="fixed bottom-4 right-4 z-30">{message && <p className="border border-accent bg-surface px-4 py-2 shadow">{message}</p>}</div>
    </ToastContext.Provider>
  );
}
