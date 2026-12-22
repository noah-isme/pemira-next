import type { ReactNode } from 'react'
import type { CameraProblem, QrScanner } from '../../hooks/useQrScanner'
import { reloadPage } from '../../utils/leavePage'
import '../../styles/TPSScanner.css'

/** Browsers inside chat and social apps often have no camera access at all. */
const IN_APP_BROWSER = /FBAN|FBAV|Instagram|Line\/|WhatsApp/i

const problems: Record<CameraProblem, { title: string; text: string }> = {
  denied: { title: 'Izin kamera ditolak', text: 'Izinkan kamera untuk situs ini, lalu coba lagi.' },
  blocked: { title: 'Kamera belum tersedia', text: 'Muat ulang halaman ini untuk memakai kamera.' },
  insecure: { title: 'Kamera memerlukan koneksi HTTPS', text: 'Halaman ini dibuka tanpa HTTPS, sehingga browser tidak memberikan kamera.' },
  unavailable: { title: 'Kamera tidak dapat dipakai', text: 'Buka halaman ini di Safari atau Chrome, dan pastikan kamera tidak dipakai aplikasi lain.' },
}

const PermissionHelp = () => (
  <ul className="error-help">
    <li>iPhone (Safari): ketuk menu aA di bilah alamat, Pengaturan Situs Web, Kamera, Izinkan. Atau Pengaturan, Safari, Kamera.</li>
    <li>Android (Chrome): ketuk ikon di kiri alamat situs, Izin, Kamera, Izinkan.</li>
    <li>Komputer: klik ikon di kiri alamat situs, lalu izinkan Kamera.</li>
  </ul>
)

type QrCameraProps = {
  scanner: QrScanner
  instruction: string
  /** What else the user can do when there is no camera. */
  fallback: ReactNode
}

/** The camera picture with its start button, torch and error texts, the same on the phone and on the panel. */
const QrCamera = ({ scanner, instruction, fallback }: QrCameraProps): JSX.Element => {
  const { videoRef, state, torch, start, toggleTorch } = scanner
  const problem = state in problems ? (state as CameraProblem) : null
  const shown = state === 'starting' || state === 'running'

  return (
    <div className="scanner-container">
      <div className="scanner-viewfinder" hidden={!shown}>
        {/* iOS needs playsInline (or the video opens fullscreen) and muted (or it does not start). */}
        <video ref={videoRef} className="scanner-video" autoPlay playsInline muted />
        <div className="scanner-overlay">
          <div className="scanner-frame">
            <div className="frame-corner tl" />
            <div className="frame-corner tr" />
            <div className="frame-corner bl" />
            <div className="frame-corner br" />
            <div className="scanner-line" />
          </div>
        </div>
      </div>

      {shown && (
        <div className="scanner-instruction" role="status">
          <p>{state === 'starting' ? 'Menyalakan kamera...' : instruction}</p>
        </div>
      )}
      {shown && torch && (
        <div className="scanner-controls">
          <button className="btn-torch" type="button" aria-pressed={torch.on} onClick={() => void toggleTorch()}>
            Lampu kilat
          </button>
        </div>
      )}

      {state === 'idle' && (
        <div className="scanner-error-state">
          <p>Browser akan meminta izin kamera. Safari dapat menanyakannya lagi setiap kali halaman dibuka.</p>
          <button className="btn-permission" type="button" onClick={() => void start()}>
            Mulai kamera
          </button>
        </div>
      )}

      {problem && (
        <div className="scanner-error-state" role="alert">
          <h3>{problems[problem].title}</h3>
          <p>{problems[problem].text}</p>
          {problem === 'denied' && <PermissionHelp />}
          {problem !== 'unavailable' && IN_APP_BROWSER.test(navigator.userAgent) && <p>Buka halaman ini di Safari atau Chrome.</p>}
          {problem !== 'insecure' && (
            <button className="btn-retry" type="button" onClick={() => (problem === 'blocked' ? reloadPage() : void start())}>
              Coba lagi
            </button>
          )}
          {fallback}
        </div>
      )}
    </div>
  )
}

export default QrCamera
