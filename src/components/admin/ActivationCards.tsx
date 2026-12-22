import { useEffect, useState } from 'react'
import type { JSX } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { createPortal } from 'react-dom'
import type { ActivationBatch } from '../../services/adminActivationCodes'
import { formatCode, setPasswordLink } from '../../utils/accountCode'
import '../../styles/ActivationCards.css'

/** A browser lays out and prints this many QR codes without trouble; a larger batch is printed part by part. */
export const CARDS_PER_PART = 500

/** The cards of a batch, over the page; printing shows nothing else. */
const ActivationCards = ({ batch, onClose }: { batch: ActivationBatch; onClose: () => void }): JSX.Element => {
  const [part, setPart] = useState(0)
  const parts = Math.max(1, Math.ceil(batch.codes.length / CARDS_PER_PART))
  const expires = batch.expires_at ? new Date(batch.expires_at).toLocaleString('id-ID') : '-'

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  return createPortal(
    <div className="activation-print" role="dialog" aria-modal="true" aria-label="Kartu kode aktivasi">
      <div className="activation-print-bar">
        {parts > 1 && (
          <label>
            Bagian{' '}
            <select value={part} onChange={(e) => setPart(Number(e.target.value))}>
              {Array.from({ length: parts }, (_, i) => (
                <option key={i} value={i}>
                  {i + 1} dari {parts}
                </option>
              ))}
            </select>
          </label>
        )}
        <button className="btn-primary" type="button" onClick={() => window.print()}>
          Cetak
        </button>
        <button className="btn-outline" type="button" autoFocus onClick={onClose}>
          Kembali
        </button>
      </div>
      <div className="activation-cards">
        {batch.codes.slice(part * CARDS_PER_PART, (part + 1) * CARDS_PER_PART).map((c) => {
          const link = setPasswordLink(window.location.origin, c.identifier, c.code)
          return (
            <article className="activation-card" key={c.voter_id}>
              <QRCodeSVG value={link} size={104} marginSize={2} title={`QR aktivasi ${c.identifier}`} />
              <div>
                <strong>{c.name}</strong>
                <span>{c.identifier}</span>
                <code>{formatCode(c.code)}</code>
                <small>{link}</small>
                <small>Berlaku sampai {expires}. Rahasia, untuk satu orang dan satu kali pakai.</small>
              </div>
            </article>
          )
        })}
      </div>
    </div>,
    document.body,
  )
}

export default ActivationCards
