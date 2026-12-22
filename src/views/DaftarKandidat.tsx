import { useMemo, useState, type JSX } from 'react'
import { useNavigate } from '@/router/compat'
import Header from '../components/Header'
import KandidatCard from '../components/shared/KandidatCard'
import EmptyState from '../components/shared/EmptyState'
import { useCurrentElection } from '../hooks/useCurrentElection'
import { usePublicCandidates } from '../hooks/usePublicCandidates'
import type { Candidate } from '../types/voting'
import { electionPhaseLabel } from '../utils/electionPhase'
import '../styles/DaftarKandidat.css'

type SortBy = 'nomor_urut' | 'nama'

const DaftarKandidat = (): JSX.Element => {
  const navigate = useNavigate()
  const [searchQuery, setSearchQuery] = useState('')
  const [filterFakultas, setFilterFakultas] = useState<string>('Semua')
  const [sortBy, setSortBy] = useState<SortBy>('nomor_urut')
  const { state, election, retry: retryElection } = useCurrentElection()
  const { candidates, loading, failed, retry: retryCandidates } = usePublicCandidates(election?.id)
  const fakultasList = useMemo(() => ['Semua', ...new Set(candidates.map((candidate) => candidate.fakultas).filter(Boolean))], [candidates])

  const filteredCandidates = useMemo(() => {
    let filtered: Candidate[] = [...candidates]

    if (searchQuery) {
      const keyword = searchQuery.toLowerCase()
      filtered = filtered.filter(
        (candidate) =>
          candidate.nama.toLowerCase().includes(keyword) ||
          candidate.fakultas.toLowerCase().includes(keyword) ||
          candidate.prodi.toLowerCase().includes(keyword),
      )
    }

    if (filterFakultas !== 'Semua') {
      filtered = filtered.filter((candidate) => candidate.fakultas === filterFakultas)
    }

    filtered.sort((a, b) => {
      if (sortBy === 'nomor_urut') {
        return a.nomorUrut - b.nomorUrut
      }
      return a.nama.localeCompare(b.nama)
    })

    return filtered
  }, [candidates, filterFakultas, searchQuery, sortBy])

  const goToCandidate = (id: number) => {
    navigate(`/kandidat/detail/${id}`)
  }

  const list = () => (
    <>
      <div className="filter-bar">
        <div className="search-box">
          <span className="search-icon">🔍</span>
          <input
            type="text"
            placeholder="Cari kandidat..."
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            className="search-input"
          />
        </div>

        <div className="filter-group">
          <select
            value={filterFakultas}
            onChange={(event) => setFilterFakultas(event.target.value)}
            className="filter-select"
          >
            {fakultasList.map((fakultas) => (
              <option key={fakultas} value={fakultas}>
                {fakultas === 'Semua' ? 'Semua Fakultas' : fakultas}
              </option>
            ))}
          </select>

          <select value={sortBy} onChange={(event) => setSortBy(event.target.value as SortBy)} className="filter-select">
            <option value="nomor_urut">Urutkan: Nomor Urut</option>
            <option value="nama">Urutkan: Nama A–Z</option>
          </select>
        </div>
      </div>

      {(searchQuery || filterFakultas !== 'Semua') && (
        <div className="results-info">
          {filteredCandidates.length > 0 ? <p>Menampilkan {filteredCandidates.length} kandidat</p> : <p>Tidak ada kandidat yang cocok dengan kriteria.</p>}
        </div>
      )}

      {filteredCandidates.length === 0 ? (
        <div className="empty-results">
          <p>Tidak ada kandidat yang ditemukan. Coba ubah filter pencarian.</p>
        </div>
      ) : (
        <div className="kandidat-grid">
          {filteredCandidates.map((candidate, index) => (
            <KandidatCard
              key={candidate.id}
              kandidat={candidate}
              onClick={goToCandidate}
              animationDelay={index * 0.1}
              photoUrl={candidate.foto}
            />
          ))}
        </div>
      )}
    </>
  )

  const placeholder = () => {
    if (state === 'none') return <EmptyState title="Belum ada pemilu aktif" description="Daftar kandidat ditampilkan setelah panitia membuka pemilu." />
    if (state === 'error' || failed) {
      return (
        <EmptyState
          title="Daftar kandidat gagal dimuat"
          description="Periksa koneksi Anda, lalu coba lagi."
          action={{ label: 'Coba Lagi', onClick: failed ? retryCandidates : retryElection }}
        />
      )
    }
    if (loading) return <EmptyState icon="⏳" description="Memuat kandidat..." />
    return <EmptyState title="Belum ada kandidat" description="Panitia belum mengumumkan kandidat untuk pemilu ini." />
  }

  return (
    <div className="kandidat-page">
      <Header />

      <main className="kandidat-main">
        <div className="kandidat-container">
          <button className="btn-back" onClick={() => navigate('/')}>
            <span className="back-icon">←</span>
            <span>Kembali ke Beranda</span>
          </button>

          <div className="page-header">
            <div className="page-header-content">
              <h1 className="page-title">Daftar Calon Ketua BEM</h1>
              {election && (
                <div className="page-meta">
                  <span className="meta-item">Periode {election.year}</span>
                  <span className="meta-divider">•</span>
                  <span className="meta-item">
                    Status: <strong>{electionPhaseLabel(election)}</strong>
                  </span>
                </div>
              )}
            </div>
            {candidates.length > 0 && (
              <div className="page-header-info">
                <div className="total-kandidat">
                  <span className="total-number">{candidates.length}</span>
                  <span className="total-label">Kandidat</span>
                </div>
              </div>
            )}
          </div>

          {candidates.length > 0 ? list() : placeholder()}
        </div>
      </main>
    </div>
  )
}

export default DaftarKandidat
