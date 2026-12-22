import type { JSX } from 'react'
import { usePemiraName } from '../hooks/useElectionYear'
import PemiraLogos from '../components/shared/PemiraLogos'
import '../styles/LoginMahasiswa.css'

/** /register: accounts come from the voter roll, so this page only explains how to activate one. */
const ActivationInfo = (): JSX.Element => (
  <div className="login-page premium-page">
    <header className="login-topbar new-appbar reveal-in">
      <div className="topbar-inner">
        <div className="topbar-left">
          <PemiraLogos size="lg" title={usePemiraName()} className="auth-logo-large" />
        </div>
      </div>
    </header>

    <main className="login-main">
      <div className="auth-shell fade-in-up">
        <div className="auth-heading">
          <p className="eyebrow">AKTIVASI AKUN</p>
          <h1>Cara Mengaktifkan Akun</h1>
          <p className="heading-sub">Akun dibuat panitia dari daftar pemilih. Anda tidak perlu mendaftar sendiri.</p>
        </div>

        <div className="login-card premium-card reveal-card">
          <ol style={{ display: 'grid', gap: '0.75rem', margin: '0 0 1.5rem', paddingLeft: '1.25rem', lineHeight: 1.6 }}>
            <li>Pastikan nama Anda ada di daftar pemilih.</li>
            <li>Ambil kode aktivasi dari panitia. Kode hanya untuk satu akun, dipakai satu kali, dan berlaku 7 hari.</li>
            <li>Buka tautan atau pindai kode QR pada kartu dari panitia, lalu buat password Anda.</li>
            <li>Masuk dengan NIM/NIDN/NIP dan password tersebut.</li>
          </ol>
          <p className="micro-security">Jangan berikan kode aktivasi kepada siapa pun. Panitia tidak akan meminta password Anda.</p>
          <a href="/login" className="btn-primary cta-premium btn-full" style={{ display: 'block', textAlign: 'center', textDecoration: 'none' }}>
            Akun sudah aktif? Masuk
          </a>
          <div className="auth-links">
            <a href="/kontak">Belum menerima kode atau nama tidak terdaftar? Hubungi panitia</a>
          </div>
        </div>
      </div>
    </main>
  </div>
)

export default ActivationInfo
