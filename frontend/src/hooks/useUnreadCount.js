import { useEffect, useState } from 'react';
import { notificationService } from '../services/api';
import { useAuth } from '../context/AuthContext';

// Polls the unread counter every 30 s while the tab is visible (plain HTTP: no websocket or extra infrastructure).
// A failed poll keeps the last known number rather than flashing an error for a badge.
export function useUnreadCount() {
  const { user } = useAuth();
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!user) return undefined;
    let stopped = false;
    const poll = () => { if (document.visibilityState === 'visible') notificationService.unreadCount().then((n) => { if (!stopped) setCount(n); }).catch(() => {}); };
    poll();
    const timer = setInterval(poll, 30_000);
    document.addEventListener('visibilitychange', poll);
    window.addEventListener('lb-notifications-changed', poll);   // fired by the Notifications page after marking items read
    return () => { stopped = true; clearInterval(timer); document.removeEventListener('visibilitychange', poll); window.removeEventListener('lb-notifications-changed', poll); };
  }, [user]);
  return count;
}
