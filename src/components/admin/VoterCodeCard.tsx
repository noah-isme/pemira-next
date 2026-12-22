import { useState } from 'react'
import type { JSX } from 'react'
import { issueVoterCode, type VoterCode } from '../../services/adminAccountCodes'
import { formatCode, setPasswordLink } from '../../utils/accountCode'
import { useToast } from '../Toast'

/** Issues an activation or reset code for one voter. The code lives only in this component's state. */
const VoterCodeCard = ({ voterId }: { voterId: number }): JSX.Element => {
  const { showToast } = useToast()
  const [issued, setIssued] = useState<VoterCode | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const issue = async () => {
    setLoading(true)
    setError(null)
    try {
      setIssued(await issueVoterCode(voterId))
    } catch (err: any) {
      setError(err?.message ?? 'Kode gagal diterbitkan.')
    } finally {
      setLoading(false)
    }
  }

  const link = issued ? setPasswordLink(window.location.origin, issued.identifier, issued.code) : ''

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(link)
      showToast('Tautan disalin.', 'success')
    } catch {
      showToast('Tautan tidak dapat disalin. Salin secara manual.', 'error')
    }
  }

  return (
    <section className="card">
      <h2>Kode Akun</h2>
      <p>
        Kode aktivasi (berlaku 7 hari) untuk akun yang belum aktif, atau kode reset password (berlaku 15 menit). Kode baru membatalkan kode
        sebelumnya yang belum dipakai.
      </p>
      {error && <p role="alert">{error}</p>}
      {issued && (
        <div role="status">
          <p>
            <strong>{issued.purpose === 'ACTIVATE' ? 'Kode aktivasi' : 'Kode reset'}:</strong> <code data-testid="account-code">{formatCode(issued.code)}</code>
          </p>
          <p style={{ overflowWrap: 'anywhere' }}>
            <strong>Tautan:</strong> <code data-testid="account-code-link">{link}</code>
          </p>
          <p>Berlaku sampai {new Date(issued.expires_at).toLocaleString('id-ID')}. Kode hanya ditampilkan sekali. Berikan langsung kepada pemilih.</p>
        </div>
      )}
      <div className="form-actions">
        <button className="btn-outline" type="button" onClick={() => void issue()} disabled={loading}>
          {loading ? 'Menerbitkan...' : issued ? 'Terbitkan Kode Baru' : 'Terbitkan Kode'}
        </button>
        {issued && (
          <>
            <button className="btn-outline" type="button" onClick={() => void copyLink()}>
              Salin Tautan
            </button>
            <button className="btn-outline" type="button" onClick={() => setIssued(null)}>
              Tutup
            </button>
          </>
        )}
      </div>
    </section>
  )
}

export default VoterCodeCard
