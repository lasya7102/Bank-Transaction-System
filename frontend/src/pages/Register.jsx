import { useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import AuthLayout from '../layouts/AuthLayout';
import Field, { Button } from '../components/Field';
import { useAuth } from '../context/AuthContext';
import { useSubmit } from '../hooks/useForm';

export default function Register() {
  const { user, register } = useAuth();
  const navigate = useNavigate();
  const [form, setForm] = useState({ name: '', email: '', password: '' });
  const { submit, loading, error, fieldErrors } = useSubmit(() => register(form));
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  if (user) return <Navigate to="/" replace />;
  return (
    <AuthLayout title="Create your account" subtitle="You can open bank accounts after signing up.">
      <form onSubmit={async (e) => { if (await submit(e)) navigate('/', { replace: true }); }} className="space-y-4" noValidate>
        {error && !Object.keys(fieldErrors).length && <p role="alert" className="rounded-md border border-danger px-3 py-2 text-sm text-danger">{error}</p>}
        <Field label="Full name" autoComplete="name" value={form.name} onChange={set('name')} error={fieldErrors.name} required />
        <Field label="Email" type="email" autoComplete="email" value={form.email} onChange={set('email')} error={fieldErrors.email} required />
        <Field label="Password" type="password" autoComplete="new-password" value={form.password} onChange={set('password')}
          error={fieldErrors.password} hint="At least 8 characters, with a letter and a digit." required />
        <Button type="submit" loading={loading}>Create account</Button>
      </form>
      <p className="mt-4 text-sm text-ink-soft">Already registered? <Link className="text-accent underline" to="/login">Log in</Link></p>
    </AuthLayout>
  );
}
