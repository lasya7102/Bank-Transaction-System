import axios from 'axios';

// One configured client. withCredentials sends the HTTP-only auth cookies; JavaScript never sees the tokens.
export const api = axios.create({ baseURL: '/api', withCredentials: true, timeout: 15000 });

let onSessionLost = () => {};
export const setSessionLostHandler = (fn) => { onSessionLost = fn; };

// SINGLE-FLIGHT refresh: if five requests fail with 401 together, only ONE refresh call is made.
// (The server rotates refresh tokens, so parallel refreshes with the same token would look like token theft.)
let refreshPromise = null;
const refreshOnce = () => (refreshPromise ??= api.post('/auth/refresh').finally(() => { refreshPromise = null; }));

const toError = (err) => {
  const apiError = err.response?.data?.error;
  const e = new Error(apiError?.message || (err.code === 'ECONNABORTED' ? 'The request timed out' : 'Cannot reach the server'));
  e.code = apiError?.code || 'NETWORK_ERROR';
  e.status = err.response?.status;
  e.details = apiError?.details;
  return e;
};

api.interceptors.response.use(
  (res) => res,
  async (err) => {
    const original = err.config;
    const isAuthCall = original?.url?.startsWith('/auth/');
    if (err.response?.status === 401 && original && !original._retried && !isAuthCall) {
      original._retried = true;
      try {
        await refreshOnce();
        return api(original);
      } catch {
        onSessionLost();
      }
    }
    return Promise.reject(toError(err));
  }
);

export const healthService = {
  ready: () => api.get('/health/ready', { validateStatus: (s) => s === 200 || s === 503 }).then((r) => r.data.data),
};

export const authService = {
  register: (body) => api.post('/auth/register', body).then((r) => r.data.data.user),
  login: (body) => api.post('/auth/login', body).then((r) => r.data.data.user),
  logout: () => api.post('/auth/logout').then((r) => r.data.data),
};

export const userService = {
  me: () => api.get('/users/me').then((r) => r.data.data.user),
  update: (body) => api.patch('/users/me', body).then((r) => r.data.data.user),
  changePassword: (body) => api.post('/users/me/change-password', body).then((r) => r.data.data),
  sessions: () => api.get('/users/me/sessions').then((r) => r.data.data.sessions),
  revokeSession: (id) => api.delete(`/users/me/sessions/${id}`).then((r) => r.data.data),
  loginHistory: () => api.get('/users/me/login-history').then((r) => r.data.data.history),
};

export const accountService = {
  list: (includeClosed = false) => api.get('/accounts', { params: { includeClosed } }).then((r) => r.data.data.accounts),
  create: (body) => api.post('/accounts', body).then((r) => r.data.data.account),
  rename: (id, nickname) => api.patch(`/accounts/${id}`, { nickname }).then((r) => r.data.data.account),
  freeze: (id) => api.post(`/accounts/${id}/freeze`, {}).then((r) => r.data.data.account),
  unfreeze: (id) => api.post(`/accounts/${id}/unfreeze`, {}).then((r) => r.data.data.account),
  close: (id) => api.post(`/accounts/${id}/close`, {}).then((r) => r.data.data.account),
  // Money-moving calls carry an Idempotency-Key: re-sending the SAME key is always safe, the server never repeats the operation.
  closeAndSweep: (id, destinationAccountId, idempotencyKey) =>
    api.post(`/accounts/${id}/close-and-sweep`, { destinationAccountId }, { headers: { 'Idempotency-Key': idempotencyKey } }).then((r) => r.data.data),
};

export const newIdempotencyKey = () => crypto.randomUUID();

export const transferService = {
  lookupRecipient: (accountNumber) => api.get(`/transfers/recipients/${accountNumber}`).then((r) => r.data.data.recipient),
  // amount stays a STRING of rupees: the server converts it to integer paise.
  create: (body, idempotencyKey) => api.post('/transfers', body, { timeout: 30000, headers: { 'Idempotency-Key': idempotencyKey } }).then((r) => r.data.data),
};

export const ledgerService = {
  list: (accountId, { beforeSeq, type, limit = 20 } = {}) =>
    api.get(`/accounts/${accountId}/ledger`, { params: { beforeSeq, type, limit } }).then((r) => r.data.data),
};

// Drop empty filters so URLs and requests stay short and the server only sees what the user actually chose.
const clean = (params) => Object.fromEntries(Object.entries(params).filter(([, v]) => v !== '' && v !== undefined && v !== null && v !== false));
const queryString = (params) => new URLSearchParams(clean(params)).toString();

export const historyService = {
  list: (params) => api.get('/transactions', { params: clean(params) }).then((r) => r.data.data),
  detail: (reference) => api.get(`/transactions/${reference}`).then((r) => r.data.data.transaction),
  // Downloads are plain GET links: the browser sends the session cookie, and the file streams straight to disk.
  exportUrl: (params) => `/api/transactions/export?${queryString(params)}`,
  statement: (accountId, from, to) => api.get(`/accounts/${accountId}/statement`, { params: { from, to } }).then((r) => r.data.data.statement),
  statementUrl: (accountId, from, to, format) => `/api/accounts/${accountId}/statement?${queryString({ from, to, format })}`,
};

export const beneficiaryService = {
  list: () => api.get('/beneficiaries').then((r) => r.data.data.beneficiaries),
  add: (accountNumber, nickname) => api.post('/beneficiaries', { accountNumber, nickname }).then((r) => r.data.data.beneficiary),
  rename: (id, nickname) => api.patch(`/beneficiaries/${id}`, { nickname }).then((r) => r.data.data.beneficiary),
  remove: (id) => api.delete(`/beneficiaries/${id}`).then((r) => r.data.data),
};

export const notificationService = {
  list: ({ before, unread } = {}) => api.get('/notifications', { params: { before, unread: unread ? 'true' : undefined } }).then((r) => r.data.data),
  unreadCount: () => api.get('/notifications/unread-count').then((r) => r.data.data.unreadCount),
  markRead: (id) => api.post(`/notifications/${id}/read`).then((r) => r.data.data.notification),
  markAllRead: () => api.post('/notifications/read-all').then((r) => r.data.data),
};

export const insightService = {
  analytics: () => api.get('/analytics').then((r) => r.data.data),
  admin: (path, params) => api.get(`/admin/${path}`, { params }).then((r) => r.data.data),
  setStatus: (id, action, reason) => api.post(`/admin/accounts/${id}/${action}`, { reason }),
};
insightService.setUserStatus = (id, action, reason) => api.post(`/admin/users/${id}/${action}`, { reason });
