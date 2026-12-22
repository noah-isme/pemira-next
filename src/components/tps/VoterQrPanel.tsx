import { useEffect, useRef, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { useNavigate } from '@/router/compat'
import { PHONE_POLL, REQUEST_TIMEOUT } from '../../config/polling'
import { useCountdown, useTpsStatus } from '../../hooks/useTpsStatus'
import { getVoterQr, rotateVoterQr, type VoterQRResult } from '../../services/voterQr'
import { stepOf, type TpsStatus } from '../../services/tpsVoting'
import { isApiError } from '../../utils/apiClient'
import { createPoller, type Poller } from '../../utils/poller'
import { withDeadline } from '../../utils/resilience'
import { createServerClock } from '../../utils/serverClock'

const REFUSALS: Record<string, string> = {
  VOTING_NOT_OPEN: 'QR tersedia setelah voting dibuka.',
  VOTING_CLOSED: 'Pemungutan suara telah ditutup.',
  ALREADY_VOTED: 'Anda sudah memilih, QR tidak diperlukan lagi.',
  TPS_NOT_ENABLED: 'Pemilihan ini tidak memakai TPS.',
  NOT_ELIGIBLE: 'Anda tidak terdaftar sebagai pemilih. Hubungi panitia.',
}

type Answer = { qr: VoterQRResult } | { refusal: string }

/** A refusal of the server is an answer, not a failed request: asking again would not change it. */
const loadQr = async (signal: AbortSignal): Promise<Answer> => {
  try {
    return { qr: await withDeadline(REQUEST_TIMEOUT.getMs, (s) => getVoterQr({ signal: s }), signal) }
  } catch (e) {
    if (isApiError(e) && REFUSALS[e.code ?? '']) return { refusal: REFUSALS[e.code!] }
    throw e
  }
}

const untilScanned = (status: TpsStatus): number | null => (stepOf(status) || !status.election.voting_open ? null : PHONE_POLL.qrMs)

/**
 * The QR an operator scans. It lives two minutes, so it is fetched again while it is on screen; meanwhile the
 * server is asked whether an operator has let the voter in, and the ballot opens by itself.
 */
const VoterQrPanel = (): JSX.Element => {
  const navigate = useNavigate()
  const [clock] = useState(createServerClock)
  const [answer, setAnswer] = useState<Answer | null>(null)
  const [failed, setFailed] = useState(false)
  const [rotating, setRotating] = useState(false)
  const [watching, setWatching] = useState(true)
  const poller = useRef<Poller<Answer> | null>(null)
  const { status } = useTpsStatus(untilScanned, watching)

  useEffect(() => {
    const p = createPoller<Answer>({
      run: loadQr,
      nextMs: (a) => ('qr' in a ? a.qr.refresh_after_seconds * 1000 : null),
      onResult: (a) => {
        if ('qr' in a) clock.sync(a.qr.server_now)
        setAnswer(a)
        setFailed(false)
      },
      onFailure: () => setFailed(true),
      baseMs: PHONE_POLL.fastMs,
      maxBackoffMs: PHONE_POLL.maxBackoffMs,
      hiddenMs: null,
    })
    poller.current = p
    p.start()
    return () => {
      poller.current = null
      p.stop()
    }
  }, [clock])

  useEffect(() => {
    if (!watching) return
    const timer = setTimeout(() => setWatching(false), PHONE_POLL.qrStopAfterMs)
    return () => clearTimeout(timer)
  }, [watching])

  const step = status ? stepOf(status) : null
  useEffect(() => {
    if (step) navigate(step)
  }, [navigate, step])

  const rotate = async () => {
    setRotating(true)
    try {
      await withDeadline(REQUEST_TIMEOUT.postMs, () => rotateVoterQr())
      await poller.current?.refresh()
    } catch {
      setFailed(true)
    } finally {
      setRotating(false)
    }
  }

  const qr = answer && 'qr' in answer ? answer.qr : null
  const left = useCountdown(qr?.expires_at, clock.now)

  if (answer && 'refusal' in answer) {
    return (
      <div className="qr-display">
        <p role="status">{answer.refusal}</p>
      </div>
    )
  }

  return (
    <div className="qr-display">
      <p className="qr-label">QR berlaku sebentar, tunjukkan ke petugas TPS:</p>
      <div className="qr-code-box">
        <div className="qr-placeholder">
          {qr && left !== 0 ? (
            <QRCodeSVG value={qr.payload} size={256} level="M" marginSize={4} title="QR check-in Anda" data-testid="voter-qr" />
          ) : (
            <p role="status">{failed ? 'Koneksi terputus, mencoba lagi...' : 'Memuat QR...'}</p>
          )}
        </div>
      </div>
      <p>Anda juga dapat memindai QR yang ditempel di TPS lewat menu Voting via TPS.</p>
      <div className="qr-actions">
        <button className="btn-secondary" type="button" onClick={() => void rotate()} disabled={rotating}>
          Buat ulang QR
        </button>
        {!watching && (
          <button className="btn-secondary" type="button" onClick={() => setWatching(true)}>
            Ketuk untuk memantau lagi
          </button>
        )}
      </div>
    </div>
  )
}

export default VoterQrPanel
