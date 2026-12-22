import { useCallback, useEffect, useState } from 'react'
import { Navigate, useNavigate } from '@/router/compat'
import QrCamera from '../components/tps/QrCamera'
import { ConnectionNotice, methodText, wibText } from '../components/tps/VisitNotices'
import { useQrScanner } from '../hooks/useQrScanner'
import { loadOnce, useTpsStatus } from '../hooks/useTpsStatus'
import { scanStation, stepOf, TPS_PATHS, type VoteConfirmation } from '../services/tpsVoting'
import { isApiError } from '../utils/apiClient'
import { createScanGate } from '../utils/scanGate'
import '../styles/TPSScanner.css'

type ScanProblem = {
  text: string
  /** Scanning again cannot help: the camera stops and this is what to do instead. */
  next?: { label: string; path: string }
}

const TEXTS: Record<string, string> = {
  QR_INVALID: 'Ini bukan QR TPS. Pindai QR yang ditempel di TPS.',
  QR_WRONG_KIND: 'Ini QR pemilih, pindai QR yang ditempel di TPS.',
  QR_REVOKED: 'QR TPS ini sudah diganti. Minta petugas menunjukkan QR yang terbaru.',
  TPS_NOT_FOUND: 'TPS tidak ditemukan. Minta bantuan petugas.',
  TPS_INACTIVE: 'TPS ini sedang tidak aktif. Minta bantuan petugas.',
}

const toDashboard = { label: 'Kembali ke Dashboard', path: '/dashboard' }

/** What a refused or failed scan means for the voter. */
export const scanProblem = (error: unknown): ScanProblem => {
  if (!isApiError(error) || error.status >= 500) return { text: 'Koneksi terputus. Pindai QR TPS sekali lagi.' }
  const details = (error.details ?? {}) as Partial<VoteConfirmation> & { reason?: string; tps?: { name: string } }
  switch (error.code) {
    case 'ALREADY_VOTED':
      return {
        text: details.method && details.voted_at ? `Anda sudah memilih ${methodText(details.method)} pada ${wibText(details.voted_at)}.` : 'Anda sudah memilih.',
        next: { label: 'Lihat konfirmasi', path: TPS_PATHS.success },
      }
    case 'CHECKIN_EXISTS':
      return {
        text: `Anda masih check-in di ${details.tps?.name ?? 'TPS lain'}. Batalkan check-in itu dulu untuk pindah TPS.`,
        next: { label: 'Lihat check-in saya', path: TPS_PATHS.validate },
      }
    case 'NOT_ELIGIBLE':
      return {
        text: details.reason === 'BLACKLISTED' ? 'Hak pilih Anda diblokir. Hubungi panitia.' : 'Anda tidak terdaftar sebagai pemilih. Hubungi panitia.',
        next: toDashboard,
      }
    case 'VOTING_CLOSED':
      return { text: 'Pemungutan suara telah ditutup.', next: toDashboard }
    case 'VOTING_NOT_OPEN':
      return { text: 'Voting belum dibuka.', next: toDashboard }
    case 'TPS_NOT_ENABLED':
      return { text: 'Pemilihan ini tidak memakai TPS.', next: toDashboard }
    case 'RATE_LIMITED':
      return { text: `Terlalu banyak percobaan. Coba lagi dalam ${error.retryAfter ?? 60} detik.` }
    default:
      return { text: TEXTS[error.code ?? ''] ?? error.message }
  }
}

const TPSScanner = (): JSX.Element => {
  const navigate = useNavigate()
  const { status, disconnected } = useTpsStatus(loadOnce)
  const [gate] = useState(createScanGate)
  const [abort] = useState(() => new AbortController())
  const [sending, setSending] = useState(false)
  const [problem, setProblem] = useState<ScanProblem | null>(null)

  const send = async (text: string) => {
    setSending(true)
    setProblem(null)
    try {
      const checkin = await scanStation(text, abort.signal)
      scanner.stop()
      navigate(checkin.status === 'APPROVED' ? TPS_PATHS.vote : TPS_PATHS.validate, { replace: true })
    } catch (e) {
      if (abort.signal.aborted) return
      const found = scanProblem(e)
      if (found.next) scanner.stop()
      else if (!isApiError(e) || e.status >= 500 || e.status === 429) gate.forget()
      setProblem(found)
      setSending(false)
    }
  }
  const scanner = useQrScanner((text) => void gate.offer(text, send))
  const { stop } = scanner

  const leave = useCallback(
    (path: string) => {
      stop()
      navigate(path)
    },
    [navigate, stop],
  )

  const step = status ? stepOf(status) : null
  useEffect(() => () => abort.abort(), [abort])
  if (step && !sending && !problem) return <Navigate to={step} replace />

  const fallback = (
    <>
      <p>Tanpa kamera Anda tetap bisa check-in: tunjukkan QR Anda, atau sebutkan NIM Anda kepada petugas.</p>
      <button className="btn-permission" type="button" onClick={() => leave(TPS_PATHS.dashboardQr)}>
        Tunjukkan QR saya ke petugas
      </button>
    </>
  )

  return (
    <div className="scanner-page">
      <div className="scanner-header">
        <button className="btn-back-scanner" type="button" onClick={() => leave(TPS_PATHS.entry)}>
          ◀ Kembali
        </button>
        <h2>Pindai QR TPS</h2>
      </div>

      {disconnected && <ConnectionNotice />}
      {sending && (
        <p className="scanner-message" role="status">
          Mengirim check-in...
        </p>
      )}
      {problem && (
        <div className="scanner-message error" role="alert">
          <p>{problem.text}</p>
          {problem.next && (
            <button className="btn-permission" type="button" onClick={() => leave(problem.next!.path)}>
              {problem.next.label}
            </button>
          )}
        </div>
      )}
      {!problem?.next && <QrCamera scanner={scanner} instruction="Arahkan kamera ke QR yang ditempel di TPS" fallback={fallback} />}
    </div>
  )
}

export default TPSScanner
