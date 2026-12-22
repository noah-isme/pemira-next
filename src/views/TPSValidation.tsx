import { useEffect } from 'react'
import { Navigate } from '@/router/compat'
import { CheckinEnded, ConnectionNotice, endingOf, VisitLoading } from '../components/tps/VisitNotices'
import { useCancellation } from '../hooks/useCancellation'
import { formatCountdown, useCountdown, useTpsStatus, whilePending } from '../hooks/useTpsStatus'
import { stepOf, TPS_PATHS } from '../services/tpsVoting'
import '../styles/TPSValidation.css'

/** The phone of a voter who waits for an operator, or whose check-in has ended. */
const TPSValidation = (): JSX.Element => {
  const { status, disconnected, deciding, clock, refresh } = useTpsStatus(whilePending)
  const { cancel, cancelling, failure, by } = useCancellation(status, refresh)
  const checkin = status?.checkin
  const pending = checkin?.status === 'PENDING'
  const left = useCountdown(pending ? checkin.expires_at : null, clock.now)
  const ranOut = pending && left === 0

  useEffect(() => {
    if (ranOut) void refresh()
  }, [ranOut, refresh])

  if (!status) return <VisitLoading disconnected={disconnected} deciding={deciding} onRetry={() => void refresh()} />
  const step = stepOf(status)
  if (step && step !== TPS_PATHS.validate) return <Navigate to={step} replace />
  const ending = endingOf(status, by) ?? (ranOut ? 'pendingExpired' : null)
  if (ending) return <CheckinEnded ending={ending} reason={checkin?.rejection_reason} />
  if (!checkin) return <Navigate to={TPS_PATHS.entry} replace />

  return (
    <div className="validation-page">
      <div className="validation-container">
        <div className="validation-card">
          <div className="validation-spinner">
            <div className="spinner" />
          </div>
          <h2>Menunggu persetujuan petugas</h2>
          <p className="validation-text">Tunjukkan kartu identitas Anda ke petugas. Layar ini berpindah sendiri setelah disetujui.</p>
          {disconnected && <ConnectionNotice />}
          <div className="validation-info">
            <div className="info-row">
              <span className="info-label">TPS</span>
              <span className="info-value">
                {checkin.tps.name} ({checkin.tps.code})
              </span>
            </div>
            <div className="info-row">
              <span className="info-label">Sisa waktu</span>
              <span className="info-value" role="timer">
                {left === null ? '-' : formatCountdown(left)}
              </span>
            </div>
          </div>
          {failure && (
            <p className="error-message" role="alert">
              {failure}
            </p>
          )}
          <div className="validation-actions">
            <button className="btn-secondary" type="button" onClick={() => void cancel()} disabled={cancelling}>
              {cancelling ? 'Membatalkan...' : 'Batalkan'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

export default TPSValidation
