import { useState } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import AuthLayout from '../layouts/AuthLayout';
import Field, { Button } from '../components/Field';
import { useAuth } from '../context/AuthContext';
import { useSubmit } from '../hooks/useForm';

export default function Login() {
  const { user, login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [form, setForm] = useState({ email: '', password: '' });
  const { submit, loading, error } = useSubmit(() => login(form));
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  if (user) return <Navigate to="/" replace />;
  return (
    <AuthLayout title="Log in" subtitle="Welcome back. Enter your details to continue.">
      <form onSubmit={async (e) => { if (await submit(e)) navigate(location.state?.from?.pathname || '/', { replace: true }); }} className="space-y-4" noValidate>
        {error && <p role="alert" className="rounded-md border border-danger px-3 py-2 text-sm text-danger">{error}</p>}
        <Field label="Email" type="email" autoComplete="email" value={form.email} onChange={set('email')} required />
        <Field label="Password" type="password" autoComplete="current-password" value={form.password} onChange={set('password')} required />
        <Button type="submit" loading={loading}>Log in</Button>
      </form>
      <p className="mt-4 text-sm text-ink-soft">New here? <Link className="text-accent underline" to="/register">Create an account</Link></p>
    </AuthLayout>
  );
}
