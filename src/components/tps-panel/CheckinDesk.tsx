import { useEffect, useState, type FormEvent } from 'react'
import { useQrScanner } from '../../hooks/useQrScanner'
import { createCheckin, panelErrorText, type NewCheckin } from '../../services/tpsPanel'
import type { StationRef } from '../../types/tpsPanel'
import { isUncertain } from '../../utils/resilience'
import { createScanGate } from '../../utils/scanGate'
import QrCamera from '../tps/QrCamera'
import '../../styles/TPSPanel.css'

type CheckinDeskProps = {
  station: StationRef
  onCheckin: (result: NewCheckin) => void
  /** The camera is released before the screen changes. */
  leaves?: boolean
  focusNim?: boolean
}

/** Checks a voter in: the camera for their QR and, always next to it, the field for their NIM. */
const CheckinDesk = ({ station, onCheckin, leaves = false, focusNim = false }: CheckinDeskProps): JSX.Element => {
  const [gate] = useState(createScanGate)
  const [abort] = useState(() => new AbortController())
  const [nim, setNim] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => () => abort.abort(), [abort])

  const send = async (voter: { qrPayload: string } | { nim: string }) => {
    setSending(true)
    setError(null)
    try {
      const result = await createCheckin(station, voter, abort.signal)
      setNim('')
      if (leaves) scanner.stop()
      onCheckin(result)
    } catch (e) {
      if (abort.signal.aborted) return
      if (isUncertain(e)) gate.forget()
      setError(panelErrorText(e))
    } finally {
      setSending(false)
    }
  }
  const scanner = useQrScanner((text) => {
    if (!sending) void gate.offer(text, (qrPayload) => send({ qrPayload }))
  })

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (nim.trim() && !sending) void send({ nim: nim.trim() })
  }

  return (
    <section className="status-card checkin-desk">
      <QrCamera scanner={scanner} instruction="Arahkan kamera ke QR pemilih" fallback={<p>Tanpa kamera: masukkan NIM pemilih di bawah.</p>} />

      <form className="nim-form" onSubmit={submit}>
        <label htmlFor="checkin-nim">NIM pemilih (tanpa QR)</label>
        <div className="queue-actions">
          <input id="checkin-nim" type="text" inputMode="text" autoComplete="off" autoFocus={focusNim} value={nim} onChange={(event) => setNim(event.target.value)} />
          <button className="btn-table primary" type="submit" disabled={!nim.trim() || sending}>
            {sending ? 'Memproses...' : 'Check-in'}
          </button>
        </div>
      </form>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
    </section>
  )
}

export default CheckinDesk
