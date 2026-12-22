import { useCallback, useEffect, useState } from 'react'
import { Navigate, useNavigate } from '@/router/compat'
import PageHeader from '../components/shared/PageHeader'
import { CHECKING_VOTE, CheckinEnded, ConnectionNotice, endingOf, ENDINGS, methodText, VisitLoading, wibText, type Ending } from '../components/tps/VisitNotices'
import { RETRY_DELAYS_MS } from '../config/polling'
import { useCancellation } from '../hooks/useCancellation'
import { useSignOut } from '../hooks/useSignOut'
import { formatCountdown, loadOnce, useCountdown, useTpsStatus } from '../hooks/useTpsStatus'
import { useVotingSession } from '../hooks/useVotingSession'
import { fetchPublicCandidates } from '../services/publicCandidates'
import { castTpsVote, castUnsettled, stepOf, TPS_PATHS, type VoteConfirmation } from '../services/tpsVoting'
import type { Candidate } from '../types/voting'
import { isApiError } from '../utils/apiClient'
import { waitOnline } from '../utils/resilience'
import '../styles/TPSVoting.css'

/**
 * `choosing`: nothing sent, or refused. After a vote was sent the choice is locked until the server settles it:
 * `sending`, `checking` (repeats by itself), `unknown` (gave up; the voter asks), `resend` (nothing recorded so far).
 */
type Phase = 'choosing' | 'sending' | 'checking' | 'unknown' | 'resend'

const FIRST_COUNTS = 'Jika kiriman sebelumnya sudah diterima, yang tercatat adalah kiriman pertama yang diterima server.'

const refusalText = (code: string | undefined, message: string): string => {
  if (code === 'CANDIDATE_INVALID') return 'Kandidat ini tidak dapat dipilih. Daftar kandidat dimuat ulang, silakan pilih lagi.'
  if (code === 'NOT_ELIGIBLE') return 'Anda tidak terdaftar sebagai pemilih. Hubungi panitia.'
  return message
}

const CandidatePhoto = ({ candidate }: { candidate: Candidate }): JSX.Element =>
  candidate.foto ? <img src={candidate.foto} alt="" /> : <span aria-hidden="true">{candidate.nomorUrut}</span>

/** The ballot of a voter whose check-in an operator approved (docs/tps-flow.md 6.1 and 9.1). */
const TPSVoting = (): JSX.Element => {
  const navigate = useNavigate()
  const signOut = useSignOut()
  const { mahasiswa } = useVotingSession()
  const { status, disconnected, deciding, clock, refresh } = useTpsStatus(loadOnce)
  const { cancel, cancelling, failure: cancelFailure, by } = useCancellation(status, refresh)
  const [leaving] = useState(() => new AbortController())

  const [candidates, setCandidates] = useState<Candidate[] | null>(null)
  const [candidatesFailed, setCandidatesFailed] = useState(false)
  const [selected, setSelected] = useState<Candidate | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [agreed, setAgreed] = useState(false)
  const [phase, setPhase] = useState<Phase>('choosing')
  /** Seconds the server asked to wait before the vote is sent again (429); its outcome is as unknown as without an answer. */
  const [askedToWait, setAskedToWait] = useState<number | null>(null)
  const [refusal, setRefusal] = useState<string | null>(null)
  const [refusedAs, setRefusedAs] = useState<Ending | null>(null)
  /** A recorded vote that may not be the choice on this screen. */
  const [recorded, setRecorded] = useState<{ vote: Partial<VoteConfirmation>; note: string } | null>(null)

  const checkin = status?.checkin
  const checkinId = checkin?.id
  const approved = checkin?.status === 'APPROVED' && !status?.voter.has_voted
  const electionId = status?.election.id
  const left = useCountdown(approved ? checkin.expires_at : null, clock.now)
  const ranOut = left === 0

  // A vote sent before this page was loaded: the choice it carried is not known here.
  const [sentBefore, setSentBefore] = useState<boolean | null>(null)
  if (sentBefore === null && checkinId !== undefined) setSentBefore(castUnsettled(checkinId))

  useEffect(() => () => leaving.abort(), [leaving])

  const loadCandidates = useCallback(async () => {
    if (!electionId) return
    try {
      setCandidates(await fetchPublicCandidates(electionId, { signal: leaving.signal }))
      setCandidatesFailed(false)
    } catch {
      if (!leaving.signal.aborted) setCandidatesFailed(true)
    }
  }, [electionId, leaving])

  useEffect(() => {
    if (approved) void loadCandidates()
  }, [approved, loadCandidates])

  // At zero the server is asked once; it may know better, or have closed the vote.
  useEffect(() => {
    if (ranOut && (phase === 'choosing' || phase === 'resend')) void refresh()
  }, [ranOut, phase, refresh])

  const step = status ? stepOf(status) : null

  const refused = async (error: unknown) => {
    const code = isApiError(error) ? error.code : undefined
    setPhase('choosing')
    setAgreed(false)
    if (code === 'CHECKIN_EXPIRED' || code === 'VOTING_CLOSED') {
      setRefusedAs(code === 'VOTING_CLOSED' ? 'closed' : 'approvedExpired')
      return
    }
    setSentBefore(false)
    setRefusal(refusalText(code, isApiError(error) ? error.message : 'Suara belum terkirim. Coba lagi.'))
    if (code === 'CANDIDATE_INVALID') {
      setSelected(null)
      setConfirming(false)
      await loadCandidates()
    } else {
      await refresh() // cancelled, expired or closed meanwhile: the server's state decides the screen
    }
  }

  const send = async () => {
    if (!checkinId || !selected) return
    setRefusal(null)
    setPhase('sending')
    for (let attempt = 0; ; attempt++) {
      try {
        const vote = await castTpsVote(checkinId, selected.id, leaving.signal)
        if (sentBefore) setRecorded({ vote, note: 'Yang tercatat adalah kiriman pertama yang diterima server.' })
        else navigate(TPS_PATHS.success, { replace: true })
        return
      } catch (e) {
        if (leaving.signal.aborted) return
        if (isApiError(e) && e.code === 'ALREADY_VOTED') {
          setRecorded({ vote: (e.details ?? {}) as Partial<VoteConfirmation>, note: 'Pilihan yang baru saja Anda kirim tidak dihitung.' })
          return
        }
        if (!castUnsettled(checkinId)) return refused(e)
        if (attempt >= RETRY_DELAYS_MS.cast.length) return setPhase('unknown')
        setPhase('checking')
        const asked = isApiError(e) && e.retryAfter ? e.retryAfter : 0
        setAskedToWait(isApiError(e) && e.status === 429 && asked > 0 ? asked : null)
        await waitOnline(Math.max(RETRY_DELAYS_MS.cast[attempt], asked * 1000), leaving.signal).catch(() => {})
        if (leaving.signal.aborted) return
        setAskedToWait(null)
      }
    }
  }

  const checkStatus = async () => {
    setPhase('checking')
    const answer = await refresh()
    // Recorded, expired and closed are shown from `status`; an open check-in may send the same ballot again.
    if (!leaving.signal.aborted) setPhase(answer ? 'resend' : 'unknown')
  }

  if (recorded) {
    const { method, voted_at: votedAt, tps } = recorded.vote
    return (
      <div className="validation-page">
        <div className="validation-container">
          <div className="validation-card" role="alert">
            <h2>Anda sudah memilih</h2>
            {method && votedAt && (
              <p className="error-message">
                Suara Anda tercatat pada {wibText(votedAt)} {methodText(method, tps)}.
              </p>
            )}
            <p className="error-message">{recorded.note}</p>
            <button className="btn-primary" type="button" onClick={() => navigate(TPS_PATHS.success, { replace: true })}>
              Lihat konfirmasi
            </button>
          </div>
        </div>
      </div>
    )
  }
  if (refusedAs) return <CheckinEnded ending={refusedAs} />
  if (!status) return <VisitLoading disconnected={disconnected} deciding={deciding} onRetry={() => void refresh()} />
  if (step && step !== TPS_PATHS.vote) return <Navigate to={step} replace />
  const ending = endingOf(status, by)
  if (ending) return <CheckinEnded ending={ending} reason={checkin?.rejection_reason} />
  if (!checkin || !approved) return <Navigate to={TPS_PATHS.entry} replace />

  const locked = phase !== 'choosing'

  return (
    <div className="tps-voting-page">
      <PageHeader title="Voting TPS" user={mahasiswa} onLogout={() => void signOut('/login')} />

      <main className="tps-voting-container">
        <div className="tps-banner">
          <div className="banner-content">
            <strong>{checkin.tps.name}</strong>
            <p>
              Sisa waktu memilih:{' '}
              <span role="timer" data-testid="ballot-countdown">
                {left === null ? '-' : formatCountdown(left)}
              </span>
            </p>
          </div>
        </div>

        {disconnected && !locked && <ConnectionNotice />}
        {ranOut && !locked && (
          <p className="ballot-notice" role="alert">
            {sentBefore ? CHECKING_VOTE : ENDINGS.approvedExpired.text}
          </p>
        )}
        {sentBefore && phase === 'choosing' && (
          <p className="ballot-notice" role="status">
            Anda pernah mengirim suara, tetapi jawabannya belum diterima. Pilih dan kirim lagi untuk memastikan. {FIRST_COUNTS}
          </p>
        )}
        {(refusal ?? cancelFailure) && (
          <p className="ballot-notice" role="alert">
            {refusal ?? cancelFailure}
          </p>
        )}

        {!confirming || !selected ? (
          <div className="voting-step-1">
            <div className="voting-header">
              <h2>Pilih Kandidat</h2>
              <p className="step-indicator">Langkah 1/2</p>
            </div>

            {!candidates && !candidatesFailed && <p role="status">Memuat daftar kandidat...</p>}
            {candidatesFailed && (
              <div role="alert">
                <p>Daftar kandidat gagal dimuat.</p>
                <button className="btn-secondary" type="button" onClick={() => void loadCandidates()}>
                  Coba lagi
                </button>
              </div>
            )}
            {candidates?.length === 0 && <p role="status">Belum ada kandidat. Minta bantuan petugas.</p>}

            <div className="kandidat-grid" role="radiogroup" aria-label="Kandidat">
              {candidates?.map((candidate) => (
                <label key={candidate.id} className={`kandidat-card-tps ${selected?.id === candidate.id ? 'selected' : ''}`}>
                  <span className="kandidat-foto">
                    <CandidatePhoto candidate={candidate} />
                  </span>
                  <span className="kandidat-info">
                    <span className="kandidat-nomor">No. {candidate.nomorUrut}</span>
                    <strong className="kandidat-nama">{candidate.nama}</strong>
                    <span className="kandidat-fakultas">{candidate.fakultas}</span>
                    <span className="kandidat-prodi">{candidate.prodi}</span>
                  </span>
                  <span className="kandidat-radio">
                    <input type="radio" name="kandidat" checked={selected?.id === candidate.id} onChange={() => setSelected(candidate)} />
                    <span className="radio-label">Pilih</span>
                  </span>
                </label>
              ))}
            </div>

            <div className="voting-actions">
              <button className="btn-next" type="button" onClick={() => setConfirming(true)} disabled={!selected || ranOut}>
                Lanjut ke Konfirmasi
              </button>
              <button className="btn-back" type="button" onClick={() => void cancel()} disabled={cancelling || !!sentBefore}>
                {cancelling ? 'Membatalkan...' : 'Batalkan check-in'}
              </button>
            </div>
          </div>
        ) : (
          <div className="voting-step-2">
            <div className="voting-header">
              <h2>Konfirmasi Pilihan</h2>
              <p className="step-indicator">Langkah 2/2</p>
            </div>

            <div className="confirmation-card">
              <h3>Anda memilih:</h3>
              <div className="selected-kandidat">
                <div className="selected-foto">
                  <CandidatePhoto candidate={selected} />
                </div>
                <div className="selected-info">
                  <div className="selected-nomor">No. {selected.nomorUrut}</div>
                  <h3>{selected.nama}</h3>
                  <p>{selected.fakultas}</p>
                  <p>{selected.prodi}</p>
                </div>
              </div>

              {phase === 'choosing' && (
                <>
                  <label className="confirmation-checkbox">
                    <input type="checkbox" checked={agreed} onChange={(event) => setAgreed(event.target.checked)} />{' '}
                    <span>Saya yakin dengan pilihan saya dan memahami bahwa keputusan ini final.</span>
                  </label>
                  <div className="voting-actions">
                    <button className="btn-submit" type="button" onClick={() => void send()} disabled={!agreed || ranOut}>
                      Kirim Suara
                    </button>
                    <button className="btn-back" type="button" onClick={() => setConfirming(false)}>
                      ← Kembali
                    </button>
                  </div>
                </>
              )}
              {phase === 'sending' && <p role="status">Mengirim suara...</p>}
              {phase === 'checking' && <p role="status">Memeriksa status suara Anda...</p>}
              {phase === 'checking' && askedToWait !== null && (
                <p role="alert">
                  Status suara belum pasti: server sedang menerima terlalu banyak kiriman. Suara Anda dikirim ulang dengan sendirinya
                  dalam {askedToWait} detik; biarkan halaman ini terbuka.
                </p>
              )}
              {phase === 'unknown' && (
                <div role="alert">
                  <h3>Status suara belum pasti</h3>
                  <p>Suara Anda sudah dikirim, tetapi jawaban server belum diterima. Periksa koneksi, lalu cek statusnya.</p>
                  <button className="btn-submit" type="button" onClick={() => void checkStatus()}>
                    Cek status
                  </button>
                </div>
              )}
              {phase === 'resend' && (
                <div role="alert">
                  <p>Server belum dapat memastikan suara Anda. Kirim ulang pilihan yang sama untuk memastikannya. {FIRST_COUNTS}</p>
                  <button className="btn-submit" type="button" onClick={() => void send()}>
                    Kirim ulang
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  )
}

export default TPSVoting
