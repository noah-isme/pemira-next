import type { JSX } from 'react'
import { usePublicCandidates } from '../hooks/usePublicCandidates'
import type { PublicElection } from '../services/publicElection'
import '../styles/CandidatesPreview.css'

type Props = {
  election: PublicElection | null
  loading: boolean
  error?: string | null
}

const CandidatesPreview = ({ election, loading, error }: Props): JSX.Element => {
  const { candidates, loading: loadingCandidates, failed } = usePublicCandidates(election?.id)

  const message = () => {
    if (loading) return 'Memuat kandidat...'
    if (error || failed) return null
    if (!election) return 'Belum ada pemilu aktif. Kandidat ditampilkan setelah panitia membuka pemilu.'
    if (loadingCandidates) return 'Memuat kandidat...'
    return candidates.length === 0 ? 'Panitia belum mengumumkan kandidat untuk pemilu ini.' : null
  }

  return (
    <section className="candidates-preview" id="kandidat">
      <div className="candidates-container">
        <h2 className="section-title">Calon Ketua BEM</h2>
        <p className="section-subtitle">Kenali visi, misi, dan profil setiap kandidat sebelum menentukan pilihan Anda.</p>
        {!loading && (error || failed) && <p className="error-text">Tidak dapat memuat data kandidat saat ini.</p>}
        {message() && <p className="section-subtitle">{message()}</p>}

        <div className="candidates-grid">
          {candidates.map((candidate) => (
            <div key={candidate.id} className="candidate-card">
              <div className="candidate-photo">
                {candidate.foto ? <img src={candidate.foto} alt={candidate.nama} /> : <div className="photo-placeholder">{candidate.nomorUrut}</div>}
              </div>
              <h3 className="candidate-name">{candidate.nama}</h3>
              <div className="candidate-number">No. Urut {candidate.nomorUrut}</div>
              <div className="candidate-info">
                {candidate.fakultas} {candidate.prodi && `– ${candidate.prodi}`} {candidate.angkatan ? `(Angkatan ${candidate.angkatan})` : ''}
              </div>
              <button className="btn-outline btn-small" onClick={() => (window.location.href = `/kandidat/detail/${candidate.id}`)}>
                Lihat Profil
              </button>
            </div>
          ))}
        </div>

        <div className="candidates-footer">
          <a href="/kandidat" className="link-view-all">
            Lihat semua kandidat →
          </a>
        </div>
      </div>
    </section>
  )
}

export default CandidatesPreview
