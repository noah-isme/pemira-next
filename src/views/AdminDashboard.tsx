import { useMemo } from 'react'
import { Link, useNavigate } from '@/router/compat'
import AdminLayout from '../components/admin/AdminLayout'
import SealNotice from '../components/admin/SealNotice'
import { useAdminDashboardData } from '../hooks/useAdminDashboardData'
import { LucideIcon } from '../components/LucideIcon'
import '../styles/AdminDashboard.css'

const AdminDashboard = (): JSX.Element => {
  const navigate = useNavigate()
  const {
    overview,
    participation,
    participationPercentage,
    tpsStatus,
    logs,
    votes,
    voteViewMode,
    setVoteViewMode,
    actions,
    lastSync,
    timeline,
    loading,
    error,
  } = useAdminDashboardData()

  const openScheduleSettings = () => navigate('/admin/pengaturan#jadwal')
  const openModeSettings = () => navigate('/admin/pengaturan#mode-voting')

  const formatRange = (start?: string | null, end?: string | null) => {
    if (!start || !end) return 'Belum diatur'
    const opts: Intl.DateTimeFormatOptions = { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }
    const startLabel = new Date(start).toLocaleDateString('id-ID', opts)
    const endLabel = new Date(end).toLocaleDateString('id-ID', opts)
    return `${startLabel} - ${endLabel}`
  }

  const voteTotal = useMemo(() => votes.reduce((sum, item) => sum + item.votes, 0), [votes])
  const topCandidateId = useMemo(() => {
    if (!votes.length) return null
    return votes.reduce((max, curr) => (curr.votes > max.votes ? curr : max), votes[0])
  }, [votes])

  return (
    <AdminLayout title="Dashboard Admin">
      <SealNotice />
      <section className="admin-hero">
        <div className="hero-top">
          <div className="hero-info">
            <p className="eyebrow">Status Pemilu</p>
            <h2>{overview.stageLabel}</h2>
            <p className="meta">Periode: {overview.votingPeriod}</p>
            <p className="meta">Mode: {overview.activeMode}</p>
          </div>
        </div>

        <div className="hero-metrics">
          <div className="metric-block">
            <span>Total DPT</span>
            <strong>{overview.totalVoters.toLocaleString('id-ID')}</strong>
          </div>
          <div className="metric-block">
            <span>Sudah Memilih</span>
            <strong>{participation.voted.toLocaleString('id-ID')}</strong>
          </div>
          <div className="metric-block">
            <span>Belum Memilih</span>
            <strong>{participation.notVoted.toLocaleString('id-ID')}</strong>
          </div>
        </div>

        <div className="hero-actions">
          <button type="button" className="btn-outline" onClick={openScheduleSettings}>Edit Jadwal</button>
          <button type="button" className="btn-primary" onClick={openModeSettings}>Atur Mode Voting</button>
        </div>
        {(loading || error) && (
          <div className="status-row">
            {loading && <span>Memuat data live...</span>}
            {error && <span className="error-text">{error}</span>}
          </div>
        )}
      </section>

      <section className="section-grid two-col">
        <article className="card vote-card">
          <div className="card-header">
            <div>
              <h3>Grafik Suara per Kandidat</h3>
              <span className="muted">{votes.length > 0 ? `Total suara: ${voteTotal.toLocaleString('id-ID')}` : 'Perolehan per kandidat tampil setelah suara disegel.'}</span>
            </div>
            <div className="chart-toggle">
              <button type="button" className={voteViewMode === 'bar' ? 'active' : ''} onClick={() => setVoteViewMode('bar')}>
                Bar
              </button>
              <button type="button" className={voteViewMode === 'pie' ? 'active' : ''} onClick={() => setVoteViewMode('pie')}>
                Pie
              </button>
            </div>
          </div>
          <div className={`vote-chart ${voteViewMode}`}>
            {voteViewMode === 'bar' ? (
              // Bar Chart View
              votes.map((candidate) => (
                <div key={candidate.id} className={`vote-item ${candidate.id === topCandidateId?.id ? 'leader' : ''}`}>
                  <div className="vote-info">
                    <strong>{candidate.name}</strong>
                    <span>{candidate.votes.toLocaleString('id-ID')} suara ({candidate.percentage}%)</span>
                  </div>
                  <div className="vote-bar-wrapper">
                    <div className="vote-bar" style={{ width: `${candidate.percentage}%` }} />
                  </div>
                </div>
              ))
            ) : (
              // Pie Chart View
              <div className="pie-chart-container">
                <svg viewBox="0 0 200 200" className="pie-chart-svg">
                  {votes.reduce((acc, candidate, index) => {
                    const colors = ['#6366f1', '#8b5cf6', '#ec4899', '#f59e0b', '#10b981', '#06b6d4']
                    const color = colors[index % colors.length]
                    const angle = (candidate.percentage / 100) * 360
                    const startAngle = acc.accumulated
                    const endAngle = startAngle + angle
                    
                    const largeArc = angle > 180 ? 1 : 0
                    const startRad = (startAngle - 90) * (Math.PI / 180)
                    const endRad = (endAngle - 90) * (Math.PI / 180)
                    
                    const x1 = 100 + 80 * Math.cos(startRad)
                    const y1 = 100 + 80 * Math.sin(startRad)
                    const x2 = 100 + 80 * Math.cos(endRad)
                    const y2 = 100 + 80 * Math.sin(endRad)
                    
                    const path = candidate.percentage > 0 
                      ? `M 100 100 L ${x1} ${y1} A 80 80 0 ${largeArc} 1 ${x2} ${y2} Z`
                      : ''
                    
                    acc.elements.push(
                      <path
                        key={candidate.id}
                        d={path}
                        fill={color}
                        stroke="#fff"
                        strokeWidth="2"
                      />
                    )
                    acc.accumulated = endAngle
                    return acc
                  }, { elements: [] as JSX.Element[], accumulated: 0 }).elements}
                </svg>
                <div className="pie-legend">
                  {votes.map((candidate, index) => {
                    const colors = ['#6366f1', '#8b5cf6', '#ec4899', '#f59e0b', '#10b981', '#06b6d4']
                    const color = colors[index % colors.length]
                    return (
                      <div key={candidate.id} className={`legend-item ${candidate.id === topCandidateId?.id ? 'leader' : ''}`}>
                        <span className="legend-color" style={{ backgroundColor: color }} />
                        <span className="legend-label">{candidate.name}</span>
                        <span className="legend-value">{candidate.votes.toLocaleString('id-ID')} ({candidate.percentage}%)</span>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
          </div>
        </article>

        <article className="card faculty-card" id="partisipasi-fakultas">
          <div className="card-header">
            <div>
              <h3>Partisipasi per Fakultas</h3>
            </div>
          </div>
          <p className="muted">Data partisipasi per fakultas belum tersedia.</p>
        </article>
      </section>

      <section className="section-grid two-col">
        <article className="card status-card">
          <div className="card-header">
            <h3>Timeline Pemilu</h3>
            <span className="muted">Tahapan & Jadwal</span>
          </div>
          <div className="status-pill-row">
            <span className="pill success">{overview.stageLabel}</span>
            <span className="pill outline">Mode: {overview.activeMode}</span>
          </div>
          <div className="timeline-phases">
            {timeline.map((phase, index) => (
              <div key={index} className="phase-item">
                <strong>{phase.label}</strong>
                <span className="muted">{formatRange(phase.start, phase.end)}</span>
              </div>
            ))}
          </div>
          <div className="status-actions">
            <button type="button" className="btn-ghost" onClick={openScheduleSettings}>Edit Jadwal</button>
            <button type="button" className="btn-ghost" onClick={openModeSettings}>Atur Mode Voting</button>
          </div>
        </article>

        <article className="card participation-premium">
          <div className="card-header">
            <div>
              <h3>Partisipasi Mahasiswa</h3>
              <p className="muted">Realtime</p>
            </div>
          </div>
          <div className="participation-meta">
            <div>
              <span>Total Peserta</span>
              <strong>{participation.totalVoters.toLocaleString('id-ID')}</strong>
            </div>
            <div>
              <span>Sudah memilih</span>
              <strong>
                {participation.voted.toLocaleString('id-ID')} ({participationPercentage}%)
              </strong>
            </div>
          </div>
          <div className="premium-progress">
            <div className="bar">
              <div style={{ width: `${participationPercentage}%` }} />
            </div>
          </div>
        </article>
      </section>

      <section className="section-grid two-col">
        <article className="card tps-status">
          <div className="card-header">
            <h3>Status TPS</h3>
            <span className="muted">Realtime</span>
          </div>
          <div className="tps-tiles">
            {tpsStatus.detail.slice(0, 5).map((item) => (
              <div key={item.id} className="tps-tile">
                <div className="tps-info">
                  <h4>{item.name}</h4>
                  <p>{item.voters.toLocaleString('id-ID')} pemilih</p>
                </div>
                {item.status === 'issue' && <span className="tps-status-pill issue">Ada check-in menunggu</span>}
              </div>
            ))}
          </div>
          <Link to="/tps-panel" className="muted-link">Panel TPS Lengkap →</Link>
        </article>

        <article className="card activity-feed">
          <div className="card-header">
            <h3>Aktivitas Pemilu</h3>
            <span className="muted">Log cepat</span>
          </div>
          <ul className="activity-list">
            {logs.slice(0, 6).map((log) => (
              <li key={log.id}>
                <span className="pulse-dot" aria-hidden />
                <div>
                  <span className="time">{log.time}</span>
                  <p>{log.message}</p>
                </div>
              </li>
            ))}
          </ul>
        </article>
      </section>

      <section className="quick-actions">
        <div className="section-header-row">
          <h3>Quick Actions</h3>
          <span className="muted">Pintasan penting</span>
        </div>
        <div className="action-grid">
          {actions.map((action) => (
            <Link key={action.id} className="action-card" to={action.href}>
              <div className="action-icon" aria-hidden>
                <LucideIcon name={action.icon ?? 'arrowRight'} size={22} />
              </div>
              <div>
                <strong>{action.label}</strong>
                <p>{action.description}</p>
              </div>
            </Link>
          ))}
        </div>
      </section>

      <section className="system-info card">
        <div className="info-block">
          <div className="info-icon" aria-hidden>
            <LucideIcon name="clock" size={22} />
          </div>
          <div className="info-text">
            <span>Terakhir Sinkronisasi</span>
            <strong>{lastSync}</strong>
          </div>
        </div>
      </section>
    </AdminLayout>
  )
}

export default AdminDashboard
