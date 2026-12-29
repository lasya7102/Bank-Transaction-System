import { useCallback, useEffect, useState } from 'react';
import { healthService } from '../services/api';

// Loads real readiness data from the backend. No fake values: failure is shown as failure.
export function useHealth() {
  const [state, setState] = useState({ loading: true, data: null, error: null });

  const refresh = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      setState({ loading: false, data: await healthService.ready(), error: null });
    } catch (e) {
      setState({ loading: false, data: null, error: e.message });
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);
  return { ...state, refresh };
}
