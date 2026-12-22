import AdminLayout from '../components/admin/AdminLayout'
import SealNotice from '../components/admin/SealNotice'
import { useMonitoringLive } from '../hooks/useMonitoringLive'
import '../styles/AdminMonitoring.css'

const AdminMonitoringLiveCount = (): JSX.Element => {
  const {
    summary,
    candidates,
    tps,
    logs,
    chartMode,
    setChartMode,
    participationPercent,
    refreshNow,
    loading,
    error,
  } = useMonitoringLive()

  return (
    <AdminLayout title="Monitoring Voting">
      <div className="monitoring-page">
        <SealNotice refreshKey={summary.lastUpdated} />
        <header className="monitoring-hero">
          <div className="hero-left">
            <div className="badge-row">
              <span className={`status-chip ${summary.statusType}`}>{summary.statusLabel}</span>
              <span className="soft-chip">Update: {summary.lastUpdated}</span>
            </div>
            <h1>Monitoring Voting & Live Count</h1>
            <p className="hero-subtitle">Pantau suara masuk, TPS, dan partisipasi secara real-time.</p>
            {error && <p className="error-text" role="alert">{error}</p>}
          </div>
          <div className="hero-actions">
            <button className="btn-outline" type="button" onClick={() => void refreshNow()} disabled={loading}>
              {loading ? 'Memuat...' : 'Refresh Sekarang'}
            </button>
          </div>
        </header>

        <section className="summary-grid">
          <article className="summary-card">
            <div className="label-row">
              <span className="pill success">Total Suara</span>
              <span className="muted">{participationPercent}%</span>
            </div>
            <h3>{summary.votesIn.toLocaleString('id-ID')} / {summary.totalVoters.toLocaleString('id-ID')}</h3>
            <div className="progress">
              <div style={{ width: `${participationPercent}%` }} />
            </div>
            <p className="muted">Partisipasi realtime</p>
          </article>
          <article className="summary-card">
            <div className="label-row">
              <span className="pill">Online</span>
              <span className="pill">TPS</span>
            </div>
            <div className="split-stat">
              <div>
                <p className="muted">Online</p>
                <strong>{summary.onlineVotes.toLocaleString('id-ID')}</strong>
              </div>
              <div>
                <p className="muted">TPS</p>
                <strong>{summary.tpsVotes.toLocaleString('id-ID')}</strong>
              </div>
            </div>
          </article>
          <article className="summary-card">
            <div className="label-row">
              <span className="pill">TPS</span>
            </div>
            <h3>{summary.tpsTotal}</h3>
            <p className="muted">Jumlah TPS</p>
          </article>
        </section>

        <section className="monitoring-grid">
          <article className="card chart-card">
            <div className="chart-header">
              <div>
                <h2>Perolehan Suara per Kandidat</h2>
                <p className="muted">Tersedia setelah suara disegel</p>
              </div>
              <div className="chart-filters">
                <div className="chart-toggle">
                  <button className={chartMode === 'bar' ? 'active' : ''} onClick={() => setChartMode('bar')} type="button">
                    Bar
                  </button>
                  <button className={chartMode === 'pie' ? 'active' : ''} onClick={() => setChartMode('pie')} type="button">
                    Pie
                  </button>
                </div>
              </div>
            </div>

            <div className={`candidate-chart ${chartMode}`}>
              {candidates.length === 0 && <p className="muted">Perolehan per kandidat belum dipublikasikan.</p>}
              {candidates.map((candidate) => (
                <div key={candidate.id} className="candidate-row">
                  <div className="candidate-info">
                    <span className="badge" style={{ background: candidate.color }} />
                    <strong>{candidate.name}</strong>
                  </div>
                  <div className="candidate-bar">
                    <div style={{ width: `${candidate.percentage}%`, background: candidate.color }} />
                  </div>
                  <div className="candidate-votes">
                    {candidate.votes.toLocaleString('id-ID')} ({candidate.percentage}%)
                  </div>
                </div>
              ))}
            </div>
          </article>

          <article className="card participation-card">
            <div className="card-header">
              <h2>Partisipasi per Fakultas</h2>
            </div>
            <p className="muted">Data partisipasi per fakultas belum tersedia.</p>
          </article>
        </section>

        <section className="card tps-card">
          <div className="card-header">
            <h2>Status TPS</h2>
            <button className="btn-link" type="button" onClick={() => (window.location.href = '/tps-panel')}>
              Buka Panel TPS →
            </button>
          </div>
          <div className="tps-grid">
            {tps.length === 0 && <p className="muted">{loading ? 'Memuat...' : 'Belum ada TPS.'}</p>}
            {tps.slice(0, 6).map((row) => (
              <div key={row.id} className="tps-tile">
                <div>
                  <h4>{row.name}</h4>
                  <p className="votes">{row.votes.toLocaleString('id-ID')} suara</p>
                </div>
                {row.note && <span className="status-pill issue">{row.note}</span>}
              </div>
            ))}
          </div>
        </section>

        <section className="card activity-card">
          <div className="card-header">
            <h2>Aktivitas Pemilu</h2>
          </div>
          <ul className="activity-list">
            {logs.slice(0, 6).map((log) => (
              <li key={log.id}>
                <span className="pulse-dot" />
                <div>
                  <span className="time">{log.timestamp}</span>
                  <p>{log.message}</p>
                </div>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </AdminLayout>
  )
}

export default AdminMonitoringLiveCount
