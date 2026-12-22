import { useState } from 'react'
import PemiraLogos from '../components/shared/PemiraLogos'
import { homeOf, isTpsPanelRole } from '../config/access'
import { signIn, signOut } from '../state/session'
import '../styles/AdminLogin.css'

const AdminLogin = (): JSX.Element => {
  const [loading, setLoading] = useState(false)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    setError(null)
    setLoading(true)
    try {
      const { role } = await signIn(username.trim(), password)
      if (isTpsPanelRole(role)) {
        // A full page load: nothing the signed-out page loaded survives. `loading` stays on until it happens.
        window.location.assign(homeOf(role) ?? '/')
        return
      }
      await signOut()
      setError('Akun ini tidak memiliki akses ke panel admin.')
    } catch (err) {
      setError((err as { message?: string })?.message ?? 'Login gagal')
    }
    setLoading(false)
  }

  return (
    <div className="admin-login-page">
      <div className="admin-login-card">
        <div className="admin-login-brand">
          <PemiraLogos size="sm" subtitle="Admin Panel" variant="kpu" />
        </div>
        <h1>Login Admin</h1>
        <p>Masuk untuk mengelola PEMIRA.</p>
        <form onSubmit={handleSubmit}>
          <label>
            Username
            <input value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" required />
          </label>
          <label>
            Password
            <div className="password-field">
              <input
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="current-password"
                required
              />
              <button type="button" className="btn-ghost" onClick={() => setShowPassword((prev) => !prev)}>
                {showPassword ? 'Hide' : 'Show'}
              </button>
            </div>
          </label>
          {error && <div className="error-box" role="alert">{error}</div>}
          <button type="submit" className="btn-primary" disabled={loading}>
            {loading ? 'Memproses...' : 'Masuk'}
          </button>
        </form>
        <a className="back-link" href="/">
          ← Kembali ke halaman utama
        </a>
      </div>
    </div>
  )
}

export default AdminLogin
