import { useState, useEffect, useRef, useMemo } from 'react'
import SignatureCanvas from 'react-signature-canvas'
import { Link, Navigate, useNavigate } from '@/router/compat'
import { useVotingSession } from '../hooks/useVotingSession'
import { useDashboardPemilih } from '../hooks/useDashboardPemilih'
import { castOnlineVote, castOutcomeUnknown, fetchRecordedVote, settleOnlineCast, signaturePng, submitSignature, VoteOutcomePendingError, type VoteConfirmation } from '../services/onlineVoting'
import { useToast } from '../components/Toast'
import type { Candidate } from '../types/voting'
import DashboardHeader from '../components/dashboard/DashboardHeader'
import DashboardFooter from '../components/dashboard/DashboardFooter'
import { CLOSED_STATUSES } from '../services/tpsVoting'
import { unansweredCastPath } from '../services/voteOutcome'
import { fetchPublicCandidateDetail, fetchPublicCandidates } from '../services/publicCandidates'
import LoadingScreen from '../components/LoadingScreen'
import '../styles/VotingOnline.css'
import '../styles/DashboardPemilihHiFi.css' // Import Dashboard styles for layout

type VotingStep = 1 | 2 | 3 | 4
type CandidateDetailResponse = Awaited<ReturnType<typeof fetchPublicCandidateDetail>>

const formatVotedAt = (votedAt: string): string =>
  new Date(votedAt).toLocaleString('id-ID', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })

const mergeCandidateDetail = (candidate: Candidate, detail: CandidateDetailResponse): Candidate => {
  const detailVision = detail.vision?.trim()
  const detailMissions = Array.isArray(detail.missions)
    ? detail.missions.map((mission) => mission.trim()).filter(Boolean)
    : []

  return {
    ...candidate,
    tagline: detail.tagline?.trim() || candidate.tagline || '',
    visi: detailVision || candidate.visi || '',
    misi: detailMissions.length > 0 ? detailMissions : candidate.misi || [],
  }
}

const getVisionSummary = (candidate: Candidate): string => {
  const visi = candidate.visi?.trim() ?? ''
  const misi = candidate.misi?.find((mission) => mission.trim())?.trim() ?? ''
  const summary = visi || misi

  if (!summary) {
    return 'Visi & Misi: belum tersedia'
  }

  const clipped = summary.length > 120 ? `${summary.slice(0, 117)}...` : summary
  return `Visi & Misi: ${clipped}`
}

/** How soon to ask again while the server is still deciding a cast. */
const PENDING_CHECK_MS = 3000

const VotingOnline = (): JSX.Element => {
  const { showToast } = useToast()
  const navigate = useNavigate()
  const { session, mahasiswa, updateSession } = useVotingSession()
  const dashboardData = useDashboardPemilih(session !== null)

  const [step, setStep] = useState<VotingStep>(1)
  const [selectedKandidat, setSelectedKandidat] = useState<Candidate | null>(null)
  const [checkboxConfirm, setCheckboxConfirm] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  // The vote the server has on record. The ballot is offered only once the server has said that there is none.
  const [recorded, setRecorded] = useState<VoteConfirmation | null>(null)
  const [recordCheck, setRecordCheck] = useState<'pending' | 'done' | 'failed'>('pending')
  const [checkAttempt, setCheckAttempt] = useState(0)
  // A cast of this tab was never answered, and the server has now said that it was not recorded before the end.
  const [castLost, setCastLost] = useState(false)
  // A cast ended without an answer: its choice is fixed and can only be sent again.
  const [choiceLocked, setChoiceLocked] = useState(false)
  // Seconds until the ballot may be sent again, when the server asked to wait.
  const [waitSeconds, setWaitSeconds] = useState(0)
  // Whether the recorded vote may be an earlier one than the choice made on this page.
  const [earlierVote, setEarlierVote] = useState<'no' | 'possible' | 'yes'>('no')
  const sigCanvas = useRef<SignatureCanvas>(null)
  const sigContainerRef = useRef<HTMLDivElement>(null)
  const [canvasDimensions, setCanvasDimensions] = useState({ width: 500, height: 200 })
  const [isSigning, setIsSigning] = useState(false)
  const [candidates, setCandidates] = useState<Candidate[]>([])
  const [loadingCandidates, setLoadingCandidates] = useState(true)
  const [candidatesFailed, setCandidatesFailed] = useState(false)
  const [candidatesAttempt, setCandidatesAttempt] = useState(0)
  const [countdownStr, setCountdownStr] = useState('--:--:--')

  // Dynamically resize canvas to match container for proper touch coordinates
  useEffect(() => {
    const container = sigContainerRef.current
    if (!container) return

    const updateCanvasSize = () => {
      const rect = container.getBoundingClientRect()
      const width = Math.floor(rect.width)
      const height = Math.max(150, Math.min(200, Math.floor(width * 0.5))) // Min 150px, max 200px
      setCanvasDimensions({ width, height })
    }

    updateCanvasSize()
    const resizeObserver = new ResizeObserver(updateCanvasSize)
    resizeObserver.observe(container)

    return () => resizeObserver.disconnect()
  }, [step]) // Re-run when step changes to signature step

  // Use Dashboard logic for voter data and stage
  const currentStage = dashboardData.currentStage
  const voterData = useMemo(() => {
    return {
      nama: dashboardData.user?.profile?.name || mahasiswa?.nama || 'Pemilih',
      nim: dashboardData.user?.username || mahasiswa?.nim || '-',
      mode: 'ONLINE' as const, // Voting page assumes ONLINE
      role: dashboardData.user?.role || 'STUDENT'
    }
  }, [dashboardData, mahasiswa])


  // Countdown Timer Logic
  // Countdown Timer Logic
  useEffect(() => {
    // Only run if we have election data
    if (!dashboardData.election?.voting_end_at) return

    const tick = () => {
      const now = new Date().getTime()
      const end = new Date(dashboardData.election!.voting_end_at!).getTime()
      const diff = end - now

      if (diff <= 0) {
        setCountdownStr('00:00:00')
        return
      }

      // Calculate absolute hours (including days) for simplicity in this compact view
      // Or if we want to match typical countdown:
      const hours = Math.floor(diff / (1000 * 60 * 60))
      const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60))
      const seconds = Math.floor((diff % (1000 * 60)) / 1000)

      setCountdownStr(
        `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`
      )
    }

    tick() // Initial call
    const timer = setInterval(tick, 1000)
    return () => clearInterval(timer)
  }, [dashboardData.election])

  const electionId = dashboardData.election?.id ?? null
  const ended = CLOSED_STATUSES.includes(dashboardData.election?.status ?? '')

  // The candidates of the election the vote is cast in.
  useEffect(() => {
    if (dashboardData.loading || !electionId) return
    const controller = new AbortController()
    const loadCandidates = async () => {
      try {
        setLoadingCandidates(true)
        setCandidatesFailed(false)
        const data = await fetchPublicCandidates(electionId, { signal: controller.signal })
        if (controller.signal.aborted) return

        const detailResults = await Promise.allSettled(
          data.map((candidate) =>
            fetchPublicCandidateDetail(electionId, candidate.id, { signal: controller.signal }),
          ),
        )
        if (controller.signal.aborted) return

        const enriched = data.map((candidate, index) => {
          const detailResult = detailResults[index]
          if (detailResult.status !== 'fulfilled') return candidate
          return mergeCandidateDetail(candidate, detailResult.value)
        })

        setCandidates(enriched)
      } catch (err) {
        if (controller.signal.aborted) return
        console.error('Failed to load candidates:', err)
        setCandidatesFailed(true)
      } finally {
        if (!controller.signal.aborted) {
          setLoadingCandidates(false)
        }
      }
    }
    loadCandidates()
    return () => controller.abort()
  }, [dashboardData.loading, electionId, candidatesAttempt])


  useEffect(() => {
    if (dashboardData.loading || !electionId) return
    const controller = new AbortController()
    let again: ReturnType<typeof setTimeout> | undefined
    fetchRecordedVote(electionId, { signal: controller.signal }).then(
      (vote) => {
        if (controller.signal.aborted) return
        if (castOutcomeUnknown(electionId) && (vote || ended)) {
          settleOnlineCast(electionId)
          setCastLost(!vote)
        }
        setRecorded(vote)
        if (vote) setStep(vote.signed ? 4 : 3)
        setRecordCheck('done')
      },
      (error) => {
        if (controller.signal.aborted) return
        // Still "checking" on the screen: the server decides a cast right now, which takes it a moment.
        if (error instanceof VoteOutcomePendingError) again = setTimeout(() => setCheckAttempt((n) => n + 1), PENDING_CHECK_MS)
        else setRecordCheck('failed')
      },
    )
    return () => {
      controller.abort()
      clearTimeout(again)
    }
  }, [dashboardData.loading, electionId, ended, checkAttempt])

  useEffect(() => {
    if (waitSeconds <= 0) return
    const timer = setTimeout(() => setWaitSeconds((s) => s - 1), 1000)
    return () => clearTimeout(timer)
  }, [waitSeconds])

  const handleSelectKandidat = (kandidat: Candidate) => {
    if (selectedKandidat?.id === kandidat.id) {
      setSelectedKandidat(null)
    } else {
      setSelectedKandidat(kandidat)
      setTimeout(() => setStep(2), 300)
    }
  }

  const handleLanjutKonfirmasi = () => {
    if (!selectedKandidat) return
    setStep(2)
    setCheckboxConfirm(false)
  }

  const handleKembali = () => {
    if (step === 2 && !choiceLocked && !isSubmitting) {
      setStep(1)
      setCheckboxConfirm(false)
    }
  }

  const handleKirimSuara = async () => {
    if (!checkboxConfirm || isSubmitting || waitSeconds > 0 || !selectedKandidat || !electionId) return

    setIsSubmitting(true)
    // Unanswered before this page was loaded, so perhaps for another choice; on this page the choice was locked.
    // Noted before the request: this one may go unanswered too, and then only its repeat is answered.
    if (castOutcomeUnknown(electionId) && !choiceLocked) setEarlierVote('possible')

    try {
      const vote = await castOnlineVote(electionId, selectedKandidat.id)
      setChoiceLocked(false)
      setRecorded(vote)

      // Update UI state immediately after success
      setStep(3)
    } catch (error: any) {
      console.error("Gagal mengirim suara", error)
      const message = error?.message || 'Gagal mengirim suara. Silakan coba lagi.'

      // Log Debug Info to Console instead of Alert


      // Recover from ALREADY_VOTED error
      if (error?.code === 'ALREADY_VOTED') {
        showToast(message, 'info')
        setChoiceLocked(false)
        setEarlierVote('yes')
        // The refusal settles that a vote is on record; the receipt only adds whether it is signed already.
        const seen = await fetchRecordedVote(electionId).catch(() => null)
        const vote = seen ?? (error.details as VoteConfirmation | undefined)
        if (vote) {
          setRecorded(vote)
          setStep(seen?.signed ? 4 : 3)
        } else {
          setRecordCheck('pending')
          setCheckAttempt((n) => n + 1)
        }
        return
      }

      // Settled by this answer: no vote is on record, so there is no earlier one to warn about.
      if (!castOutcomeUnknown(electionId)) setEarlierVote('no')
      setChoiceLocked(castOutcomeUnknown(electionId))
      if (error?.status === 429) setWaitSeconds(error.retryAfter ?? 0)
      showToast(message, 'error')
    } finally {
      setIsSubmitting(false)
    }
  }

  const handleSimpanSignature = async () => {
    if (!recorded || !electionId) return
    if (!sigCanvas.current || sigCanvas.current.isEmpty()) {
      showToast("Mohon tanda tangan terlebih dahulu", 'warning')
      return
    }

    setIsSigning(true)
    const signatureData = signaturePng(sigCanvas.current.getCanvas())

    try {
      try {
        await submitSignature(electionId, signatureData)
      } catch (error: any) {
        // Already stored, for one by a request whose answer was lost: the vote is complete.
        if (error?.code !== 'SIGNATURE_EXISTS') throw error
      }

      updateSession({ hasVoted: true, votingStatus: 'voted' })
      showToast("Voting Berhasil! Terima kasih atas partisipasi Anda.", 'success')
      setStep(4)
    } catch (error: any) {
      console.error("Gagal menyimpan tanda tangan", error)
      const message = error?.message || 'Gagal menyimpan tanda tangan. Silakan coba lagi.'

      showToast(message, 'error')
    } finally {
      setIsSigning(false)
    }
  }

  const handleClearSignature = () => {
    sigCanvas.current?.clear()
  }

  if (!session) {
    return <Navigate to="/login" replace />
  }

  if (dashboardData.loading) {
    return (
      <div className="dashboard-pemilih-page">
        <LoadingScreen fullScreen message="Memuat data..." />
      </div>
    )
  }

  // If not in voting stage (and not just finished voting), show message
  // Allow step 4 (Result) to be shown even if weird stage glitch happens
  // Nor when a vote is on record, or may be: that is said first.
  const unanswered = electionId !== null && castOutcomeUnknown(electionId)
  const mayBeRecorded = recorded !== null || (unanswered && recordCheck !== 'done')
  if ((currentStage !== 'voting' || castLost) && step !== 4 && !mayBeRecorded) {
    return (
      <div className="dashboard-pemilih-page">
        <DashboardHeader voterData={voterData} />
        <main className="dashboard-main">
          <div className="dashboard-container">
            <div className="voting-container">
              <div className="status-block status-info">
                <div className="status-icon">ℹ️</div>
                <div className="status-content">
                  {castLost ? (
                    <>
                      <h2>Voting telah ditutup</h2>
                      <p>Suara yang Anda kirim dari perangkat ini tidak sempat tercatat sebelum pemungutan suara ditutup.</p>
                    </>
                  ) : (
                    <>
                      <h2>{ended ? 'Voting telah ditutup' : 'Voting Belum Dibuka'}</h2>
                      <p>Sistem mendeteksi saat ini adalah tahap: <strong>{currentStage.toUpperCase()}</strong></p>
                    </>
                  )}
                  <Link to="/dashboard">
                    <button className="btn-secondary">Kembali ke Dashboard</button>
                  </Link>
                </div>
              </div>
            </div>
          </div>
        </main>
        <DashboardFooter />
      </div>
    )
  }

  if (recordCheck === 'pending') {
    return (
      <div className="dashboard-pemilih-page">
        <LoadingScreen fullScreen message="Memeriksa status suara Anda..." />
      </div>
    )
  }

  const earlierVoteNotice = earlierVote !== 'no' && (
    <p className="confirmation-warning" role="alert">
      {earlierVote === 'yes'
        ? 'Suara itu sudah tercatat sebelumnya. Pilihan yang baru saja Anda kirim tidak dihitung.'
        : 'Kiriman sebelumnya dari perangkat ini tidak sempat terjawab. Yang tercatat adalah kiriman pertama yang diterima server.'}
    </p>
  )

  if (recordCheck === 'failed' || recorded?.method === 'TPS') {
    return (
      <div className="dashboard-pemilih-page">
        <DashboardHeader voterData={voterData} />
        <main className="dashboard-main">
          <div className="dashboard-container">
            <div className="voting-container">
              <div className="status-block status-info" role="status">
                <div className="status-content">
                  {recorded ? (
                    <>
                      <h2>Suara Anda sudah tercatat</h2>
                      <p>Tercatat pada {formatVotedAt(recorded.voted_at)} melalui TPS.</p>
                      {earlierVoteNotice}
                      <Link to="/dashboard">
                        <button className="btn-secondary">Kembali ke Dashboard</button>
                      </Link>
                    </>
                  ) : (
                    <>
                      <h2>Status suara belum dapat diperiksa</h2>
                      <p>Periksa koneksi Anda, lalu coba lagi.</p>
                      <button
                        className="btn-primary"
                        onClick={() => {
                          setRecordCheck('pending')
                          setCheckAttempt((n) => n + 1)
                        }}
                      >
                        Coba Lagi
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        </main>
        <DashboardFooter />
      </div>
    )
  }

  return (
    <div className="dashboard-pemilih-page">
      <DashboardHeader voterData={voterData} />

      <main className="dashboard-main">
        <div className="dashboard-container">

          <div className="voting-container" style={{ marginTop: 0 }}>
            <h2 className="section-title" style={{ marginBottom: '1rem' }}>
              🗳 PEMILIHAN ONLINE
            </h2>

            {step === 1 && (
              <div className="voting-status-bar">
                <div className="status-item">
                  <span className="status-label">Status Pemilih:</span>
                  <span className="status-value status-belum">{unansweredCastPath(electionId ?? undefined) ? 'BELUM PASTI' : 'BELUM MEMILIH'}</span>
                </div>
                <div className="status-item">
                  <span className="status-label">Waktu Tersisa:</span>
                  {/* Timer */}
                  <span className="status-value status-timer">{countdownStr}</span>
                </div>
              </div>
            )}

            <div className="progress-steps">
              <div className={`step-item ${step >= 1 ? 'active' : ''} ${step > 1 ? 'completed' : ''}`}>
                <div className="step-number">1</div>
                <div className="step-label">Pilih Kandidat</div>
              </div>
              <div className="step-line" />
              <div className={`step-item ${step >= 2 ? 'active' : ''} ${step > 2 ? 'completed' : ''}`}>
                <div className="step-number">2</div>
                <div className="step-label">Konfirmasi</div>
              </div>
              <div className="step-line" />
              <div className={`step-item ${step >= 3 ? 'active' : ''} ${step > 3 ? 'completed' : ''}`}>
                <div className="step-number">3</div>
                <div className="step-label">Tanda Tangan</div>
              </div>
              <div className="step-line" />
              <div className={`step-item ${step >= 4 ? 'active' : ''}`}>
                <div className="step-number">4</div>
                <div className="step-label">Selesai</div>
              </div>
            </div>

            {step === 1 && !recorded && (
              <div className="voting-step">
                <div className="step-header">
                  <h1 className="step-title">Pilih pasangan calon Anda:</h1>
                </div>
                {unanswered && (
                  <p className="confirmation-warning" role="status">
                    Anda pernah mengirim suara, tetapi jawabannya belum diterima. Pilih dan kirim lagi untuk memastikan. Jika
                    kiriman sebelumnya sudah diterima, yang tercatat adalah kiriman pertama yang diterima server.
                  </p>
                )}

                {loadingCandidates ? (
                  <div className="loading-candidates">
                    <div className="app-loading-spinner" />
                    <p>Memuat daftar kandidat...</p>
                  </div>
                ) : candidatesFailed ? (
                  <div className="loading-candidates" role="alert">
                    <p>Daftar kandidat gagal dimuat.</p>
                    <button className="btn-secondary" type="button" onClick={() => setCandidatesAttempt((n) => n + 1)}>
                      Muat Ulang Kandidat
                    </button>
                  </div>
                ) : (
                  <div className="kandidat-voting-grid">
                    {candidates.map((kandidat) => (
                      <div
                        key={kandidat.id}
                        className={`kandidat-voting-card ${selectedKandidat?.id === kandidat.id ? 'selected' : ''
                          }`}
                        onClick={() => handleSelectKandidat(kandidat)}
                      >
                        <div className="kandidat-hero">
                          <div className="kandidat-photo">
                            <img
                              src={kandidat.foto || `https://ui-avatars.com/api/?name=${encodeURIComponent(kandidat.nama)}&size=300&background=random`}
                              alt={kandidat.nama}
                              loading="lazy"
                              onError={(e) => {
                                (e.target as HTMLImageElement).src = `https://ui-avatars.com/api/?name=${encodeURIComponent(kandidat.nama)}&size=300&background=random`
                              }}
                            />
                          </div>
                          <div className="kandidat-info">
                            <div className="candidate-number">PASLON {kandidat.nomorUrut.toString().padStart(2, '0')}</div>
                            <h3>{kandidat.nama}</h3>
                            <p className="visi-ringkas">{getVisionSummary(kandidat)}</p>
                          </div>
                        </div>
                        <div className="kandidat-actions">
                          <button
                            className="btn-detail"
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation()
                              navigate(`/dashboard/kandidat/detail/${kandidat.id}`)
                            }}
                          >
                            Lihat Detail
                          </button>
                          <button
                            className={`btn-select ${selectedKandidat?.id === kandidat.id ? 'selected' : ''}`}
                            type="button"
                          >
                            {selectedKandidat?.id === kandidat.id ? '✓ Dipilih' : 'PILIH'}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="voting-actions">
                  <Link to="/dashboard">
                    <button className="btn-secondary">Kembali ke Dashboard</button>
                  </Link>
                </div>
              </div>
            )}

            {step === 2 && !recorded && selectedKandidat && (
              <div className="voting-step">
                <div className="confirmation-modal">
                  <div className="confirmation-header">
                    <h2>Konfirmasi Pilihan</h2>
                  </div>
                  <div className="confirmation-body">
                    <p className="confirmation-text">
                      Anda memilih <strong>PASLON {selectedKandidat.nomorUrut.toString().padStart(2, '0')}</strong>
                      <br />
                      <span style={{ fontSize: '1.5rem', fontWeight: 800, color: '#2d3748', display: 'block', margin: '0.5rem 0' }}>
                        {selectedKandidat.nama}
                      </span>
                    </p>

                    <div className="confirmation-checkbox-container" style={{ margin: '1rem 0', display: 'flex', gap: '0.5rem', alignItems: 'center', justifyContent: 'center' }}>
                      <input
                        type="checkbox"
                        id="confirm-check"
                        checked={checkboxConfirm}
                        disabled={choiceLocked}
                        onChange={(e) => setCheckboxConfirm(e.target.checked)}
                        style={{ transform: 'scale(1.2)' }}
                      />
                      <label htmlFor="confirm-check" style={{ cursor: 'pointer' }}>
                        Saya menyatakan pilihan ini benar dan sadar.
                      </label>
                    </div>

                    <p className="confirmation-warning">
                      Setelah mengirim, suara tidak dapat diubah.
                    </p>
                    {choiceLocked && (
                      <p className="confirmation-warning" role="alert">
                        Status suara belum pasti: server belum memberi kepastian. Suara Anda mungkin sudah tercatat, jadi pilihan ini tidak
                        dapat diganti. Kirim ulang untuk memastikannya; suara Anda tetap dihitung satu kali.
                      </p>
                    )}
                  </div>

                  <div className="confirmation-actions">
                    {!choiceLocked && (
                      <button className="btn-secondary" onClick={handleKembali} disabled={isSubmitting}>
                        BATAL
                      </button>
                    )}
                    <button
                      className="btn-primary"
                      onClick={handleKirimSuara}
                      disabled={isSubmitting || waitSeconds > 0 || !checkboxConfirm}
                    >
                      {isSubmitting ? 'Mengirim...' : waitSeconds > 0 ? `KIRIM ULANG (${waitSeconds} detik lagi)` : choiceLocked ? 'KIRIM ULANG' : 'LANJUT KE TTD'}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {step === 3 && recorded && (
              <div className="voting-step">
                <div className="confirmation-modal" style={{ maxWidth: '600px' }}>
                  <div className="confirmation-header">
                    <h2>Tanda Tangan Digital</h2>
                  </div>
                  <div className="confirmation-body">
                    <p className="confirmation-text" role="status">
                      Suara Anda tercatat pada {formatVotedAt(recorded.voted_at)} secara online.
                    </p>
                    {earlierVoteNotice}
                    <p className="confirmation-text" style={{ marginBottom: '1rem' }}>
                      Silakan tanda tangan di bawah ini untuk memvalidasi suara Anda.
                    </p>

                    <div ref={sigContainerRef} className="signature-canvas-container" style={{ border: '2px dashed #ccc', borderRadius: '8px', overflow: 'hidden', backgroundColor: '#fff' }}>
                      <SignatureCanvas
                        ref={sigCanvas}
                        penColor="black"
                        canvasProps={{
                          width: canvasDimensions.width,
                          height: canvasDimensions.height,
                          className: 'sigCanvas',
                          style: { width: '100%', height: `${canvasDimensions.height}px`, display: 'block', touchAction: 'none' }
                        }}
                      />
                    </div>

                    <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '0.5rem' }}>
                      <button
                        type="button"
                        onClick={handleClearSignature}
                        style={{ background: 'none', border: 'none', color: '#666', textDecoration: 'underline', cursor: 'pointer', fontSize: '0.9rem' }}
                      >
                        Hapus / Ulangi
                      </button>
                    </div>
                  </div>

                  <div className="confirmation-actions">
                    <button
                      className="btn-primary"
                      onClick={handleSimpanSignature}
                      disabled={isSigning}
                      style={{ width: '100%' }}
                    >
                      {isSigning ? 'Menyimpan...' : 'KIRIM SUARA SAH'}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {step === 4 && recorded && (
              <div className="voting-result">
                <div className="result-card">
                  <div className="result-icon">🎉</div>
                  <h2>Terima Kasih!</h2>
                  <p role="status">Suara Anda telah dicatat dalam sistem PEMIRA UNIWA.</p>
                  {earlierVoteNotice}
                  <div className="result-info">
                    <div className="info-row">
                      <span className="info-label">Tercatat pada</span>
                      <span className="info-value">{formatVotedAt(recorded.voted_at)}</span>
                    </div>
                    <div className="info-row">
                      <span className="info-label">Melalui</span>
                      <span className="info-value">Online</span>
                    </div>
                  </div>
                  <Link to="/dashboard">
                    <button className="btn-primary">Kembali ke Dashboard</button>
                  </Link>
                </div>
              </div>
            )}
          </div>
        </div>
      </main>

      <DashboardFooter />
    </div>
  )
}

export default VotingOnline
