import { useEffect, useState } from 'react'
import type { JSX } from 'react'
import { useNavigate } from '@/router/compat'
import { usePemiraName } from '../hooks/useElectionYear'
import PemiraLogos from '../components/shared/PemiraLogos'
import LoadingScreen from '../components/LoadingScreen'
import { setPassword } from '../services/auth'
import { formatCode, normaliseCode, parseSetPasswordFragment } from '../utils/accountCode'
import '../styles/LoginMahasiswa.css'

type ResetFormData = {
  identifier: string
  code: string
  newPassword: string
  confirmPassword: string
}

const MIN_PASSWORD_LENGTH = 8

/**
 * /reset-password: sets the password of an account with an activation or reset code. The link and QR code of a card
 * carry identifier and code in the URL fragment, which is never sent to the server.
 */
const ResetPassword = (): JSX.Element => {
  const pemiraName = usePemiraName()
  const navigate = useNavigate()
  const [formData, setFormData] = useState<ResetFormData>({
    identifier: '',
    code: '',
    newPassword: '',
    confirmPassword: '',
  })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirm, setShowConfirm] = useState(false)
  const [shake, setShake] = useState(false)
  const [reveal, setReveal] = useState(false)

  useEffect(() => {
    const raf = window.requestAnimationFrame(() => setReveal(true))
    return () => window.cancelAnimationFrame(raf)
  }, [])

  useEffect(() => {
    const readFragment = () => {
      const given = parseSetPasswordFragment(window.location.hash)
      if (!given) return
      setFormData((prev) => ({ ...prev, identifier: given.identifier, code: formatCode(normaliseCode(given.code) ?? given.code) }))
      // The code does not stay in the address bar or the browser's history.
      window.history.replaceState(null, '', window.location.pathname + window.location.search)
    }
    readFragment()
    window.addEventListener('hashchange', readFragment)
    return () => window.removeEventListener('hashchange', readFragment)
  }, [])

  useEffect(() => {
    if (!shake) return
    const timer = window.setTimeout(() => setShake(false), 300)
    return () => window.clearTimeout(timer)
  }, [shake])
  const triggerShake = () => setShake(true)

  const handleChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = event.target
    setFormData((prev) => ({ ...prev, [name]: value }))
    setError(null)
    setSuccess(null)
  }

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    const identifier = formData.identifier.trim()

    if (!identifier) {
      setError('NIM/NIDN/NIP wajib diisi.')
      triggerShake()
      return
    }

    const code = normaliseCode(formData.code)
    if (!code) {
      setError('Kode terdiri dari 12 huruf dan angka, tanpa 0, O, 1, dan I. Periksa lagi kode dari panitia.')
      triggerShake()
      return
    }

    if (formData.newPassword.length < MIN_PASSWORD_LENGTH) {
      setError(`Password minimal ${MIN_PASSWORD_LENGTH} karakter.`)
      triggerShake()
      return
    }

    if (formData.newPassword !== formData.confirmPassword) {
      setError('Konfirmasi password tidak cocok.')
      triggerShake()
      return
    }

    setLoading(true)
    setError(null)
    setSuccess(null)
    try {
      await setPassword(identifier, code, formData.newPassword)
      setSuccess('Password berhasil disimpan. Silakan masuk dengan password baru Anda.')
      setFormData((prev) => ({ ...prev, code: '', newPassword: '', confirmPassword: '' }))
    } catch (err: any) {
      setError(err?.message ?? 'Password gagal disimpan. Coba lagi.')
      triggerShake()
    } finally {
      setLoading(false)
    }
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
            <p className="eyebrow">AKTIVASI DAN RESET PASSWORD</p>
            <h1>Atur Password</h1>
            <p className="heading-sub">Masukkan NIM/NIDN/NIP, kode dari panitia, dan password baru Anda.</p>
          </div>

          <div className={`login-card premium-card ${reveal ? 'reveal-card' : ''} ${shake ? 'shake' : ''}`}>
            {error && (
              <div className="alert alert-error" role="alert">
                <span className="alert-icon">!</span>
                <span>{error}</span>
              </div>
            )}
            {success && (
              <div className="alert alert-success" role="status">
                <span className="alert-icon">OK</span>
                <span>{success}</span>
              </div>
            )}
            {/* method="post": a submit before the page's script runs must not put the code and password in the URL. */}
            <form method="post" onSubmit={handleSubmit} className="login-form">
              <label className="form-field">
                <span className="field-label">NIM/NIDN/NIP</span>
                <input
                  name="identifier"
                  value={formData.identifier}
                  onChange={handleChange}
                  autoComplete="username"
                  required
                />
              </label>
              <label className="form-field">
                <span className="field-label">Kode Aktivasi atau Reset</span>
                <input
                  name="code"
                  value={formData.code}
                  onChange={handleChange}
                  placeholder="XXXX-XXXX-XXXX"
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  required
                />
              </label>
              <label className="form-field">
                <span className="field-label">Password Baru</span>
                <div className="password-field">
                  <input
                    name="newPassword"
                    type={showPassword ? 'text' : 'password'}
                    value={formData.newPassword}
                    onChange={handleChange}
                    autoComplete="new-password"
                    minLength={MIN_PASSWORD_LENGTH}
                    required
                  />
                  <button type="button" className="btn-ghost" onClick={() => setShowPassword((prev) => !prev)}>
                    {showPassword ? 'Hide' : 'Show'}
                  </button>
                </div>
              </label>
              <label className="form-field">
                <span className="field-label">Konfirmasi Password</span>
                <div className="password-field">
                  <input
                    name="confirmPassword"
                    type={showConfirm ? 'text' : 'password'}
                    value={formData.confirmPassword}
                    onChange={handleChange}
                    autoComplete="new-password"
                    minLength={MIN_PASSWORD_LENGTH}
                    required
                  />
                  <button type="button" className="btn-ghost" onClick={() => setShowConfirm((prev) => !prev)}>
                    {showConfirm ? 'Hide' : 'Show'}
                  </button>
                </div>
              </label>

              <button type="submit" className="btn-primary cta-premium btn-full" disabled={loading}>
                {loading ? 'Memproses...' : 'Simpan Password'}
              </button>
              <div className="auth-links">
                <a href="/login" onClick={(event) => { event.preventDefault(); navigate('/login') }}>
                  Kembali ke Login
                </a>
                <a href="/kontak">Belum punya kode? Hubungi panitia</a>
              </div>
            </form>
          </div>
        </div>
      </main>

      {loading && (
        <div className="app-loading-overlay">
          <LoadingScreen message="Menyimpan password..." inline />
        </div>
      )}
    </div>
  )
}

export default ResetPassword
