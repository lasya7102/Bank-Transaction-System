import { useCallback, useEffect, useState } from 'react';
import { accountService } from '../services/api';

// Loads the user's accounts from the backend. The server is the only source of balances and statuses.
export function useAccounts(includeClosed) {
  const [state, setState] = useState({ loading: true, accounts: [], error: '' });
  const refresh = useCallback(async () => {
    try { setState({ loading: false, accounts: await accountService.list(includeClosed), error: '' }); }
    catch (e) { setState((s) => ({ ...s, loading: false, error: e.message })); }
  }, [includeClosed]);
  useEffect(() => { refresh(); }, [refresh]);
  return { ...state, refresh };
}
