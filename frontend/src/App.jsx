import { Route, Routes } from 'react-router-dom';
import AppLayout from './layouts/AppLayout';
import ProtectedRoute from './components/ProtectedRoute';
import SystemStatus from './pages/SystemStatus';
import Profile from './pages/Profile';
import Accounts from './pages/Accounts';
import Transfer from './pages/Transfer';
import AccountLedger from './pages/AccountLedger';
import Transactions from './pages/Transactions';
import TransactionDetail from './pages/TransactionDetail';
import Statement from './pages/Statement';
import Beneficiaries from './pages/Beneficiaries';
import Notifications from './pages/Notifications';
import Dashboard from './pages/Dashboard';
import Admin from './pages/Admin';
import Login from './pages/Login';
import Register from './pages/Register';

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/register" element={<Register />} />
      <Route element={<ProtectedRoute />}>
        <Route element={<AppLayout />}>
          <Route index element={<SystemStatus />} />
          <Route path="dashboard" element={<Dashboard />} />
          <Route path="admin" element={<Admin />} />
          <Route path="accounts" element={<Accounts />} />
          <Route path="accounts/:id/ledger" element={<AccountLedger />} />
          <Route path="accounts/:id/statement" element={<Statement />} />
          <Route path="transactions" element={<Transactions />} />
          <Route path="transactions/:reference" element={<TransactionDetail />} />
          <Route path="beneficiaries" element={<Beneficiaries />} />
          <Route path="notifications" element={<Notifications />} />
          <Route path="transfer" element={<Transfer />} />
          <Route path="profile" element={<Profile />} />
          <Route path="*" element={<p className="text-ink-soft">That page does not exist.</p>} />
        </Route>
      </Route>
    </Routes>
  );
}
