import { useCallback, useEffect, useState } from 'react'
import { fetchPublicCandidateDetail, fetchPublicCandidates } from '../services/publicCandidates'
import type { CandidateDetail } from '../types/voting'
import { isApiError } from '../utils/apiClient'
import { useCurrentElection } from './useCurrentElection'

const toEmbedUrl = (raw?: string | null): string => {
  if (!raw) return ''
  const url = raw.trim()
  if (!url) return ''
  if (url.includes('youtube.com/embed/')) return url
  try {
    const parsed = new URL(url)
    if (parsed.hostname.includes('youtu.be')) {
      const id = parsed.pathname.replace('/', '').trim()
      return id ? `https://www.youtube.com/embed/${id}` : url
    }
    if (parsed.hostname.includes('youtube.com')) {
      const id = parsed.searchParams.get('v')
      return id ? `https://www.youtube.com/embed/${id}` : url
    }
  } catch {
    // ignore
  }
  return url.replace('watch?v=', 'embed/')
}

const loadProfile = async (electionId: number, candidateId: number, signal: AbortSignal): Promise<CandidateDetail> => {
  const detail = await fetchPublicCandidateDetail(electionId, candidateId, { signal })
  return {
    id: detail.id,
    nomorUrut: detail.number,
    nama: detail.name,
    fakultas: detail.faculty_name ?? '',
    prodi: detail.study_program_name ?? '',
    angkatan: detail.cohort_year?.toString() ?? '',
    foto: detail.photo_url ?? '',
    tagline: detail.tagline ?? '',
    verified: true,
    visi: detail.vision ?? '',
    misi: detail.missions ?? [],
    programKerja: (detail.main_programs ?? []).map((prog, index) => ({ id: index + 1, title: prog.title, description: prog.description })),
    pengalaman: [],
    kampanye: {
      videoUrl: toEmbedUrl(detail.media?.video_url),
      posterUrl: detail.media?.gallery_photos?.[0] ?? '',
      pdfUrl: detail.media?.document_manifesto_url ?? '',
    },
  }
}

/** What the list says about the candidate, for when only the detail cannot be loaded. */
const loadBasics = async (electionId: number, candidateId: number, signal: AbortSignal): Promise<CandidateDetail | null> => {
  const item = (await fetchPublicCandidates(electionId, { signal })).find((candidate) => candidate.id === candidateId)
  if (!item) return null
  return {
    ...item,
    tagline: item.tagline ?? '',
    verified: false,
    visi: item.visi ?? '',
    misi: item.misi ?? [],
    programKerja: [],
    pengalaman: [],
    kampanye: { videoUrl: '', posterUrl: '', pdfUrl: '' },
  }
}

export type CandidateProblem = 'no-election' | 'not-found' | 'error'

export const candidateProblems: Record<CandidateProblem, { title: string; description: string }> = {
  'no-election': { title: 'Belum ada pemilu aktif', description: 'Profil kandidat ditampilkan setelah panitia membuka pemilu.' },
  'not-found': { title: 'Kandidat tidak ditemukan', description: 'Kandidat ini tidak ada pada pemilu yang sedang aktif.' },
  error: { title: 'Kandidat gagal dimuat', description: 'Periksa koneksi Anda, lalu coba lagi.' },
}

type Loaded = { key: string; kandidat: CandidateDetail | null; problem: CandidateProblem | null }

/** One candidate of the active election; a candidate of another election is not found. */
export const useCandidateProfile = (candidateId: number) => {
  const { state, election, retry: retryElection } = useCurrentElection()
  const electionId = election?.id
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [attempt, setAttempt] = useState(0)
  const key = `${electionId}/${candidateId}`

  useEffect(() => {
    if (!electionId || !Number.isInteger(candidateId)) return
    const controller = new AbortController()
    const { signal } = controller
    const load = async (): Promise<Omit<Loaded, 'key'>> => {
      try {
        return { kandidat: await loadProfile(electionId, candidateId, signal), problem: null }
      } catch (err) {
        if (isApiError(err) && err.status === 404) return { kandidat: null, problem: 'not-found' }
        const kandidat = await loadBasics(electionId, candidateId, signal)
        return { kandidat, problem: kandidat ? null : 'not-found' }
      }
    }
    load()
      .catch((): Omit<Loaded, 'key'> => ({ kandidat: null, problem: 'error' }))
      .then((result) => {
        if (!signal.aborted) setLoaded({ key, ...result })
      })
    return () => controller.abort()
  }, [electionId, candidateId, key, attempt])

  const retry = useCallback(() => {
    setLoaded(null)
    setAttempt((n) => n + 1)
    if (!electionId) retryElection()
  }, [electionId, retryElection])

  const current = loaded?.key === key ? loaded : null
  let problem = current?.problem ?? null
  if (!Number.isInteger(candidateId)) problem = 'not-found'
  else if (state === 'none') problem = 'no-election'
  else if (state === 'error') problem = 'error'

  return { kandidat: problem ? null : (current?.kandidat ?? null), problem, loading: !problem && !current, electionYear: election?.year ?? null, retry }
}
