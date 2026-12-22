import type { Candidate } from '../types/voting'
import { apiRequest } from '../utils/apiClient'

type PublicCandidateResponse = {
  id: number
  number: number
  name: string
  faculty_name?: string
  study_program_name?: string
  cohort_year?: number
  photo_url?: string
  tagline?: string
  vision?: string
  missions?: string[]
}

type PublicCandidateDetailResponse = PublicCandidateResponse & {
  short_bio?: string
  long_bio?: string
  tagline?: string
  vision?: string
  missions?: string[]
  main_programs?: {
    title: string
    description: string
    category?: string
  }[]
  media?: {
    video_url?: string | null
    gallery_photos?: string[]
    document_manifesto_url?: string | null
  }
}

const mapCandidate = (item: PublicCandidateResponse): Candidate => ({
  id: item.id,
  nomorUrut: item.number,
  nama: item.name,
  fakultas: item.faculty_name ?? '',
  prodi: item.study_program_name ?? '',
  angkatan: item.cohort_year?.toString() ?? '',
  foto: item.photo_url ?? '',
  tagline: item.tagline ?? '',
  visi: item.vision ?? '',
  misi: item.missions ?? [],
})

/** More than any election has. The endpoint gives 10 unless asked for more. */
const LIMIT = 500
type CandidatePage = { items?: PublicCandidateResponse[]; pagination?: { total_items?: number } }

/**
 * Every public candidate of the election, by ballot number, from one answer. A ballot that lacks a candidate is worse
 * than none, so an answer that does not hold as many as it says there are fails. Pages are never put together: two of
 * them can be from different moments (each has its own cached copy) and still add up. The election is always named by
 * the caller: a guess here showed another one's candidates.
 */
export const fetchPublicCandidates = async (electionId: number, options?: { signal?: AbortSignal }): Promise<Candidate[]> => {
  const response = await apiRequest<{ data?: CandidatePage }>(`/elections/${electionId}/candidates?page=1&limit=${LIMIT}`, { signal: options?.signal })
  const { items, pagination } = response?.data ?? {}
  if (!Array.isArray(items) || typeof pagination?.total_items !== 'number') throw new Error('Invalid candidates response')
  if (items.length !== pagination.total_items || new Set(items.map((c) => c.id)).size !== items.length) throw new Error('Incomplete candidates response')
  return [...items].sort((a, b) => a.number - b.number).map(mapCandidate)
}

export const fetchPublicCandidateDetail = async (
  electionId: number,
  candidateId: number,
  options?: { signal?: AbortSignal },
): Promise<PublicCandidateDetailResponse> => {
  const { signal } = options ?? {}
  const parseDetail = (response: any) => response?.data ?? response

  const response = await apiRequest<any>(`/elections/${electionId}/candidates/${candidateId}`, { signal })
  const detail = parseDetail(response)
  if (!detail) throw new Error('Invalid candidate detail response')
  return detail as PublicCandidateDetailResponse
}
