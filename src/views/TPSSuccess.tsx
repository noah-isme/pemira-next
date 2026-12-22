import { Navigate, useNavigate } from '@/router/compat'
import { VisitLoading, methodText, wibText } from '../components/tps/VisitNotices'
import { useSignOut } from '../hooks/useSignOut'
import { loadOnce, useTpsStatus } from '../hooks/useTpsStatus'
import { stepOf, TPS_PATHS } from '../services/tpsVoting'
import '../styles/TPSSuccess.css'

/** That a vote exists, when, how and where; never for whom (docs/tps-flow.md 6.1). */
const TPSSuccess = (): JSX.Element => {
  const navigate = useNavigate()
  const signOut = useSignOut()
  const { status, disconnected, deciding, refresh } = useTpsStatus(loadOnce)

  if (!status) return <VisitLoading disconnected={disconnected} deciding={deciding} onRetry={() => void refresh()} />
  const { voter } = status
  if (!voter.has_voted) return <Navigate to={stepOf(status) ?? TPS_PATHS.entry} replace />

  return (
    <div className="tps-success-page">
      <div className="success-container">
        <div className="success-card">
          <div className="success-icon" aria-hidden="true">
            <div className="checkmark-circle">
              <svg className="checkmark" viewBox="0 0 52 52">
                <circle className="checkmark-circle-bg" cx="26" cy="26" r="25" fill="none" />
                <path className="checkmark-check" fill="none" d="M14.1 27.2l7.1 7.2 16.7-16.8" />
              </svg>
            </div>
          </div>

          <h1 className="success-title">Suara Anda telah tercatat</h1>
          <p className="success-message">Anda sudah memilih {methodText(voter.voted_method, voter.voted_tps)}. Terima kasih!</p>

          <div className="success-details">
            <div className="detail-item">
              <div className="detail-content">
                <span className="detail-label">Waktu</span>
                <span className="detail-value">{wibText(voter.voted_at)}</span>
              </div>
            </div>
            <div className="detail-item">
              <div className="detail-content">
                <span className="detail-label">Metode</span>
                <span className="detail-value">{voter.voted_method === 'ONLINE' ? 'Online' : 'TPS'}</span>
              </div>
            </div>
            {voter.voted_tps && (
              <div className="detail-item">
                <div className="detail-content">
                  <span className="detail-label">Lokasi TPS</span>
                  <span className="detail-value">{voter.voted_tps.name}</span>
                </div>
              </div>
            )}
          </div>

          <div className="success-actions">
            <button className="btn-dashboard" type="button" onClick={() => navigate('/dashboard')}>
              Kembali ke Dashboard
            </button>
            <button className="btn-secondary" type="button" onClick={() => void signOut('/login')}>
              Keluar
            </button>
          </div>
          <div className="success-footer">
            <p>Memakai ponsel milik panitia atau orang lain? Tekan Keluar sebelum mengembalikannya.</p>
          </div>
        </div>
      </div>
    </div>
  )
}

export default TPSSuccess
