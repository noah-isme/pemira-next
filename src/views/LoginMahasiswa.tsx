// @ts-nocheck -- legacy Vite SPA file with pre-existing type errors (never typechecked by `vite build`); see docs/parity/spa-host-notes.md
import { useEffect, useRef, useState } from 'react'
import { usePemiraName } from '../hooks/useElectionYear'
import PemiraLogos from '../components/shared/PemiraLogos'
import { homeOf } from '../config/access'
import { signIn } from '../state/session'
import LoadingScreen from '../components/LoadingScreen'
import '../styles/LoginMahasiswa.css'

type LoginFormData = {
  username: string
  password: string
}

const LoginMahasiswa = (): JSX.Element => {
  const pemiraName = usePemiraName()
  const infoRef = useRef<HTMLDivElement | null>(null)

  const [formData, setFormData] = useState<LoginFormData>({
    username: '',
    password: '',
  })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showPassword, setShowPassword] = useState(false)
  const [shake, setShake] = useState(false)
  const [reveal, setReveal] = useState(false)

  useEffect(() => {
    const raf = window.requestAnimationFrame(() => setReveal(true))
    return () => window.cancelAnimationFrame(raf)
  }, [])

  const handleInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = event.target
    setFormData((prev) => ({ ...prev, [name]: value }))
    setError(null)
  }

  const resolveLoginError = (err: any) => {
    const fallback = 'NIM/NIDN/NIP atau password salah.'
    const message = err?.message
    if (!message) return fallback
    const lowered = String(message).toLowerCase()
    if (lowered.includes('username')) return fallback
    return message
  }

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault()
    setLoading(true)
    setError(null)
    signIn(formData.username.trim(), formData.password)
      .then((user) => {
        // A full page load: nothing the signed-out page loaded survives. `loading` stays on until it happens.
        window.location.assign(homeOf(user.role) ?? '/')
      })
      .catch((err: any) => {
        setLoading(false)
        setError(resolveLoginError(err))
        setShake(true)
        setTimeout(() => setShake(false), 300)
      })
  }

  return (
    <div className="login-page premium-page">
      <header className={`login-topbar new-appbar ${reveal ? 'reveal-in' : ''}`}>
        <div className="topbar-inner">
          <div className="topbar-left">
            <PemiraLogos size="lg" title={pemiraName} className="auth-logo-large" />
          </div>
        </div>
      </header>

      <main className="login-main">
        <div className="auth-shell fade-in-up">
          <div className="auth-heading">
            <p className="eyebrow">LOGIN</p>
            <h1>Masuk Pemilih</h1>
            <p className="heading-sub">Gunakan akun PEMIRA yang sudah Anda aktifkan.</p>
          </div>

          <div className={`login-card premium-card ${reveal ? 'reveal-card' : ''} ${shake ? 'shake' : ''}`}>
            <form onSubmit={handleSubmit} className="login-form">
              <label className="form-field">
                <span className="field-label">NIM/NIDN/NIP</span>
                <input name="username" value={formData.username} onChange={handleInputChange} autoComplete="username" required />
              </label>
              <label className="form-field">
                <span className="field-label">Password</span>
                <div className="password-field">
                  <input
                    name="password"
                    type={showPassword ? 'text' : 'password'}
                    value={formData.password}
                    onChange={handleInputChange}
                    autoComplete="current-password"
                    required
                  />
                  <button type="button" className="btn-ghost" onClick={() => setShowPassword((prev) => !prev)}>
                    {showPassword ? 'Hide' : 'Show'}
                  </button>
                </div>
                {error && <p className="field-error">{error}</p>}
              </label>

              <p className="micro-security">Pastikan Anda mengakses dari perangkat yang aman.</p>

              <button type="submit" className="btn-primary cta-premium btn-full" disabled={loading || !formData.username || !formData.password}>
                {loading ? 'Memproses...' : 'Masuk untuk Memilih'}
              </button>
              <div className="auth-links">
                <a href="/register">Akun belum aktif? Cara aktivasi</a>
                <a href="/reset-password">Lupa password? Reset di sini</a>
              </div>
            </form>
          </div>

          <details className="info-accordion" ref={infoRef}>
            <summary>
              <span>ℹ️ Info penting</span>
              <span className="accordion-icon">+</span>
            </summary>
            <div className="accordion-body">
              <ul>
                <li>Gunakan akun yang sudah Anda aktifkan dengan kode dari panitia.</li>
                <li>Jangan membagikan password atau kode aktivasi kepada siapa pun.</li>
                <li>Akun dibuat dari daftar pemilih; tidak ada pendaftaran mandiri.</li>
              </ul>
            </div>
          </details>
        </div>
      </main>

      {loading && (
        <div className="app-loading-overlay">
          <LoadingScreen message="Memproses login..." inline />
        </div>
      )}
    </div>
  )
}

export default LoginMahasiswa
