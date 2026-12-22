import { useEffect, useState } from 'react'
import PageHeader from '../components/shared/PageHeader'
import { useVotingSession } from '../hooks/useVotingSession'
import { fetchElectionResults, type ElectionResults as Results, type ResultsGroup } from '../services/electionResults'
import { fetchCurrentElection } from '../services/publicElection'
import '../styles/ElectionResults.css'

/** How often the page asks again while the votes are being sealed. */
const POLL_MS = 30_000

type Published = Extract<Results, { state: 'PUBLISHED' }>

const formatNumber = (value: number) => value.toLocaleString('id-ID')
const formatPercent = (value: number) => `${value.toLocaleString('id-ID', { maximumFractionDigits: 2 })}%`
const paslon = (value: number) => `PASLON ${String(value).padStart(2, '0')}`
const groupLabel = (group: ResultsGroup) =>
  group.leaves.map((leaf) => (leaf.channel === 'ONLINE' ? 'Online' : (leaf.tps_name ?? leaf.tps_code ?? 'TPS'))).join(' + ')

const messages: Record<Exclude<Results['state'], 'PUBLISHED'>, string> = {
  NOT_AVAILABLE: 'Hasil belum tersedia. Hasil ditampilkan setelah masa voting berakhir.',
  FINALISING: 'Hasil sedang difinalkan. Halaman ini diperbarui otomatis.',
  UNAVAILABLE: 'Hasil belum dapat ditampilkan. Silakan hubungi panitia.',
  WITHHELD: 'Jumlah suara terlalu sedikit untuk menampilkan perolehan tiap kandidat tanpa membuka kerahasiaan pilihan.',
}

const PublishedResults = ({ results }: { results: Published }): JSX.Element => {
  const top = Math.max(...results.candidates.map((candidate) => candidate.votes))
  const leaders = results.candidates.filter((candidate) => candidate.votes === top)
  const winner = leaders.length === 1 ? leaders[0] : null

  return (
    <>
      <div className="winner-section">
        <h1>{winner ? 'Perolehan Suara Terbanyak' : 'Perolehan Suara Seri'}</h1>
        {winner ? (
          <>
            <div className="winner-name">
              {paslon(winner.number)} — {winner.name}
            </div>
            <div className="winner-votes">
              Perolehan: {formatNumber(winner.votes)} suara ({formatPercent(winner.percentage)})
            </div>
          </>
        ) : (
          <div className="winner-votes">
            {leaders.map((candidate) => paslon(candidate.number)).join(' dan ')} memperoleh {formatNumber(top)} suara
          </div>
        )}
      </div>

      <section className="rekapitulasi-section">
        <h2>Rekapitulasi Suara</h2>
        <p>Total suara: {formatNumber(results.total_votes)}</p>
        <div className="rekapitulasi-content">
          {results.candidates.map((candidate) => (
            <div key={candidate.candidate_id} className="candidate-result-row">
              <div className="candidate-result-label">
                {paslon(candidate.number)} — {candidate.name}
              </div>
              <div className="candidate-result-bar-container" aria-hidden>
                <div className={`candidate-result-bar ${candidate === winner ? 'winner' : ''}`} style={{ width: `${candidate.percentage}%` }} />
              </div>
              <div className="candidate-result-stats">
                {formatPercent(candidate.percentage)} ({formatNumber(candidate.votes)} suara)
              </div>
            </div>
          ))}
        </div>
      </section>

      {results.groups.length > 1 && (
        <section className="rekapitulasi-section">
          <h2>Perolehan per Tempat Memilih</h2>
          <div className="results-table-wrapper">
            <table className="results-table">
              <thead>
                <tr>
                  <th scope="col">Tempat memilih</th>
                  {results.candidates.map((candidate) => (
                    <th key={candidate.candidate_id} scope="col">
                      {paslon(candidate.number)}
                    </th>
                  ))}
                  <th scope="col">Total</th>
                </tr>
              </thead>
              <tbody>
                {results.groups.map((group) => (
                  <tr key={group.key}>
                    <th scope="row">{groupLabel(group)}</th>
                    {group.candidates.map((share) => (
                      <td key={share.candidate_id}>{formatNumber(share.votes)}</td>
                    ))}
                    <td>{formatNumber(group.total_votes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p>Tempat memilih dengan kurang dari lima suara digabung dengan tempat lain untuk menjaga kerahasiaan pilihan.</p>
        </section>
      )}

      <div className="publish-info">
        <p>Suara disegel pada: {new Date(results.sealed_at).toLocaleString('id-ID', { dateStyle: 'long', timeStyle: 'short' })}</p>
      </div>
    </>
  )
}

const ElectionResults = (): JSX.Element => {
  const { mahasiswa } = useVotingSession()
  const [results, setResults] = useState<Results | null>(null)
  const [error, setError] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    let timer: number | undefined
    const load = async () => {
      try {
        const { id } = await fetchCurrentElection({ signal: controller.signal })
        const next = await fetchElectionResults(id, { signal: controller.signal })
        if (controller.signal.aborted) return
        setResults(next)
        setError(false)
        if (next.state === 'FINALISING') timer = window.setTimeout(load, POLL_MS)
      } catch (err) {
        if (controller.signal.aborted) return
        console.error('Failed to load election results', err)
        setError(true)
      }
    }
    void load()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [attempt])

  const content = () => {
    if (error) {
      return (
        <div className="no-results" role="alert">
          <p>Hasil pemilihan gagal dimuat.</p>
          <button
            type="button"
            className="btn-retry"
            onClick={() => {
              setError(false)
              setAttempt((value) => value + 1)
            }}
          >
            Coba Lagi
          </button>
        </div>
      )
    }
    if (!results) {
      return (
        <div className="loading-spinner" role="status">
          <div className="spinner" />
          <p>Memuat hasil pemilihan...</p>
        </div>
      )
    }
    if (results.state !== 'PUBLISHED') {
      return (
        <div className="no-results" role="status">
          <p>{messages[results.state]}</p>
          {results.state === 'WITHHELD' && <p>Total suara: {formatNumber(results.total_votes)}</p>}
        </div>
      )
    }
    return (
      <div className="results-container">
        <PublishedResults results={results} />
      </div>
    )
  }

  return (
    <div className="results-page">
      <PageHeader title="Hasil Akhir PEMIRA UNIWA" user={mahasiswa} />
      <main className="results-main">{content()}</main>
    </div>
  )
}

export default ElectionResults
