import { useState, type JSX } from 'react'
import { useNavigate, useParams } from '@/router/compat'
import { useVotingSession } from '../hooks/useVotingSession'
import { useDashboardPemilih } from '../hooks/useDashboardPemilih'
import { candidateProblems, useCandidateProfile } from '../hooks/useCandidateProfile'
import { LucideIcon } from '../components/LucideIcon'
import EmptyState from '../components/shared/EmptyState'
import '../styles/VoterCandidates.css'
import '../styles/DetailKandidat.css'
import '../styles/VoterCandidateDetail.css'

type TabId = 'visi' | 'program' | 'pengalaman' | 'kampanye'

const tabs: Array<{ id: TabId; label: string }> = [
  { id: 'visi', label: 'Visi & Misi' },
  { id: 'program', label: 'Program Kerja' },
  { id: 'pengalaman', label: 'Pengalaman' },
  { id: 'kampanye', label: 'Materi Kampanye' },
]

const VoterCandidateDetail = (): JSX.Element => {
  const navigate = useNavigate()
  const { id } = useParams()
  const candidateId = Number(id)

  const { session, mahasiswa } = useVotingSession()
  const dashboardData = useDashboardPemilih(session !== null)

  const [activeTab, setActiveTab] = useState<TabId>('visi')
  const { kandidat, problem, loading, electionYear, retry } = useCandidateProfile(candidateId)

  const handleBack = () => {
    navigate('/dashboard/kandidat')
  }

  const voterName = dashboardData.user?.profile?.name || mahasiswa?.nama || 'Pemilih'
  const welcomeSubtitle = kandidat ? `Profil ${kandidat.nama}` : 'Kenali visi misi calon ketua BEM Anda'

  return (
    <div className="voter-candidates-page voter-candidate-detail-page">
      <header className="candidates-header">
        <div className="header-top">
          <button className="back-button" onClick={handleBack}>
            <LucideIcon name="arrowLeft" className="back-icon" size={20} />
          </button>
          <h1 className="header-title">Detail Kandidat</h1>
          <div className="header-spacer"></div>
        </div>

        <div className="header-welcome">
          <p className="welcome-text">Halo, <strong>{voterName}</strong></p>
          <p className="welcome-subtitle">{welcomeSubtitle}</p>
        </div>
      </header>

      <main className="candidate-detail-content">
        {loading && (
          <div className="candidates-loading">
            <div className="loading-spinner"></div>
            <p>Memuat kandidat...</p>
          </div>
        )}

        {problem && (
          <div className="candidate-detail-empty">
            <EmptyState
              {...candidateProblems[problem]}
              action={problem === 'error' ? { label: 'Coba Lagi', onClick: retry } : { label: 'Kembali ke Daftar Kandidat', onClick: handleBack }}
            />
          </div>
        )}

        {kandidat && (
          <div className="detail-container">
            <div className="kandidat-hero">
              <div className="hero-left">
                <div className="kandidat-photo-large">
                  {kandidat.foto ? (
                    <img src={kandidat.foto} alt={`Foto ${kandidat.nama}`} loading="lazy" />
                  ) : (
                    <div className="photo-placeholder-large">{kandidat.nama.charAt(0)}</div>
                  )}
                </div>

                <div className="kandidat-identity">
                  <div className="identity-nomor">
                    <span className="nomor-label-small">No. Urut</span>
                    <span className="nomor-value-large">{String(kandidat.nomorUrut).padStart(2, '0')}</span>
                  </div>
                </div>
              </div>

              <div className="hero-right">
                <div className="hero-badge">Calon Ketua BEM {electionYear}</div>
                <h1 className="identity-nama">{kandidat.nama}</h1>
                <p className="identity-fakultas">{kandidat.fakultas}</p>
                <p className="identity-detail">
                  {kandidat.prodi} • Angkatan {kandidat.angkatan}
                </p>
                {kandidat.tagline && <p className="hero-tagline">"{kandidat.tagline}"</p>}

                {kandidat.verified && (
                  <div className="verification-badge">
                    <span className="verify-icon">✓</span>
                    <span>Diverifikasi Panitia</span>
                  </div>
                )}

                {!kandidat.verified && (
                  <div className="verification-badge" style={{ background: '#fef9c3', borderColor: '#fde047', color: '#854d0e' }}>
                    <span>ℹ</span>
                    <span>Detail kandidat gagal dimuat, menampilkan data dasar.</span>
                  </div>
                )}
              </div>
            </div>

            <div className="tab-navigation">
              {tabs.map((tab) => (
                <button
                  key={tab.id}
                  className={`tab-item ${activeTab === tab.id ? 'active' : ''}`}
                  onClick={() => setActiveTab(tab.id)}
                  type="button"
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {activeTab === 'visi' && (
              <section className="tab-section" key="visi">
                <h3>Visi</h3>
                <p className="visi-text">{kandidat.visi || 'Visi belum tersedia.'}</p>

                <h3>Misi</h3>
                {kandidat.misi.length > 0 ? (
                  <ul className="misi-list">
                    {kandidat.misi.map((misi, index) => (
                      <li key={`${misi}-${index}`}>
                        <span className="misi-number">{index + 1}</span>
                        <p>{misi}</p>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="empty-content">Misi belum tersedia.</p>
                )}
              </section>
            )}

            {activeTab === 'program' && (
              <section className="tab-section" key="program">
                <h3>Program Kerja</h3>
                {kandidat.programKerja.length > 0 ? (
                  <div className="program-grid">
                    {kandidat.programKerja.map((program, index) => (
                      <div className="program-card" key={`${program.title}-${index}`}>
                        <div className="program-number">{index + 1}</div>
                        <div>
                          <h4>{program.title}</h4>
                          <p>{program.description}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="empty-content">Program kerja belum tersedia.</p>
                )}
              </section>
            )}

            {activeTab === 'pengalaman' && (
              <section className="tab-section" key="pengalaman">
                <h3>Pengalaman Organisasi</h3>
                {kandidat.pengalaman.length > 0 ? (
                  <div className="experience-list">
                    {kandidat.pengalaman.map((item, index) => (
                      <div key={`${item.posisi}-${index}`} className="experience-card">
                        <div className="experience-year">{item.tahun}</div>
                        <div>
                          <h4>{item.posisi}</h4>
                          <p>{item.detail}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="empty-content">Pengalaman organisasi belum tersedia.</p>
                )}
              </section>
            )}

            {activeTab === 'kampanye' && (
              <section className="tab-section" key="kampanye">
                <h3>Materi Kampanye</h3>
                <div className="kampanye-media">
                  {kandidat.kampanye.videoUrl && (
                    <div className="kampanye-video">
                      <iframe
                        title={`Video ${kandidat.nama}`}
                        src={kandidat.kampanye.videoUrl}
                        frameBorder="0"
                        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                        allowFullScreen
                      />
                    </div>
                  )}
                  <div className="kampanye-files">
                    {kandidat.kampanye.posterUrl && (
                      <a href={kandidat.kampanye.posterUrl} className="kampanye-link" target="_blank" rel="noopener noreferrer">
                        📄 Poster Kampanye
                      </a>
                    )}
                    {kandidat.kampanye.pdfUrl && (
                      <a href={kandidat.kampanye.pdfUrl} className="kampanye-link" target="_blank" rel="noopener noreferrer">
                        📘 Program Kerja Lengkap (PDF)
                      </a>
                    )}
                    {!kandidat.kampanye.videoUrl && !kandidat.kampanye.posterUrl && !kandidat.kampanye.pdfUrl && (
                      <p className="empty-content">Materi kampanye belum tersedia.</p>
                    )}
                  </div>
                </div>
              </section>
            )}
          </div>
        )}
      </main>

      <footer className="candidates-footer">
        <nav className="footer-nav">
          <button className="nav-item" onClick={() => navigate('/dashboard')}>
            <LucideIcon name="home" className="nav-icon" size={24} />
            <span className="nav-label">Beranda</span>
          </button>
          <button className="nav-item active" onClick={handleBack}>
            <LucideIcon name="users" className="nav-icon" size={24} />
            <span className="nav-label">Kandidat</span>
          </button>
          <button className="nav-item" onClick={() => navigate('/dashboard/riwayat')}>
            <LucideIcon name="scroll" className="nav-icon" size={24} />
            <span className="nav-label">Riwayat</span>
          </button>
          <button className="nav-item" onClick={() => navigate('/dashboard/bantuan')}>
            <LucideIcon name="helpCircle" className="nav-icon" size={24} />
            <span className="nav-label">Bantuan</span>
          </button>
          <button className="nav-item" onClick={() => navigate('/dashboard/profil')}>
            <LucideIcon name="user" className="nav-icon" size={24} />
            <span className="nav-label">Profil</span>
          </button>
        </nav>
      </footer>
    </div>
  )
}

export default VoterCandidateDetail
