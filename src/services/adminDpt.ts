// @ts-nocheck -- legacy Vite SPA file with pre-existing type errors (never typechecked by `vite build`); see docs/parity/spa-host-notes.md
import { getActiveElectionId } from '../state/activeElection'
import type { AcademicStatus, ActivationStatus, DPTEntry, ElectionVoterStatus, VoterStatus, VotingMethod, VoterType, AcademicStatusAPI } from '../types/dptAdmin'
import { apiFetchBlob, apiRequest } from '../utils/apiClient'

// API response types matching the contract
type DptApiItem = {
  // New API fields (election_voters)
  election_voter_id?: number
  election_id?: number
  voter_id: number
  nim: string
  name: string
  email?: string
  faculty_code?: string
  faculty_name?: string
  faculty?: string
  study_program_code?: string
  study_program_name?: string
  study_program?: string
  cohort_year?: number | string
  class_label?: string
  semester?: string | number
  academic_status?: AcademicStatusAPI
  has_account?: boolean
  activation_status?: ActivationStatus
  has_voted?: boolean
  is_blacklisted?: boolean // ← BARU
  voter_type?: VoterType | string
  type?: string
  category?: string
  role?: string
  // New API: election_voter status fields
  status?: 'PENDING' | 'VERIFIED' | 'REJECTED' | 'VOTED' | 'BLOCKED' | {
    is_eligible?: boolean
    has_voted?: boolean
    last_vote_at?: string | null
    last_vote_channel?: string | null
    last_tps_id?: number | null
    digital_signature_url?: string | null // URL to signature image in Supabase Storage
  }
  election_voter_status?: ElectionVoterStatus // detail answer: the status as the list shows it
  voting_method?: 'ONLINE' | 'TPS'
  tps_id?: number | null
  checked_in_at?: string | null
  voted_at?: string | null
  updated_at?: string
  digital_signature_url?: string | null
}

// Lookup response type
export type UpsertVoterRequest = {
  voter_type: VoterType
  nim: string
  name: string
  email: string
  phone?: string
  faculty_code?: string
  faculty_name?: string
  study_program_code?: string
  study_program_name?: string
  cohort_year?: number
  semester?: number
  academic_status?: AcademicStatusAPI
  lecturer_id?: number | null
  staff_id?: number | null
  voting_method: 'ONLINE' | 'TPS'
  status?: 'PENDING' | 'VERIFIED' | 'REJECTED' | 'BLOCKED'
  tps_id?: number | null
}

// Upsert response type
export type UpsertVoterResponse = {
  voter_id: number
  election_voter_id: number
  status: string
  voting_method: string
  tps_id: number | null
  created_voter: boolean
  created_election_voter: boolean
  duplicate_in_election: boolean
}

const mapVotingMethod = (channel?: string | null): VotingMethod => {
  if (!channel) return '-'
  if (channel.toUpperCase() === 'ONLINE') return 'online'
  if (channel.toUpperCase() === 'TPS') return 'tps'
  return channel.toLowerCase()
}

const mapStatus = (item: DptApiItem): VoterStatus => {
  // Check if blacklisted first
  if (item.is_blacklisted === true) return 'blacklist'
  
  // New API: check voted_at or status='VOTED' or top-level has_voted
  if (item.voted_at) return 'sudah'
  if (item.has_voted) return 'sudah'
  if (typeof item.status === 'string' && item.status === 'VOTED') return 'sudah'
  // Legacy API: check status.has_voted
  if (typeof item.status === 'object' && item.status?.has_voted) return 'sudah'
  return 'belum'
}

const mapAcademicStatus = (status?: AcademicStatusAPI): AcademicStatus => {
  if (!status || status === 'ACTIVE') return 'aktif'
  if (status === 'ON_LEAVE') return 'cuti'
  if (status === 'INACTIVE' || status === 'GRADUATED' || status === 'DROPPED') return 'nonaktif'
  return 'aktif'
}

const mapVoterType = (raw?: string): 'mahasiswa' | 'dosen' | 'staf' | string | undefined => {
  const value = (raw ?? '').toLowerCase()
  if (!value) return undefined
  if (value === 'lecturer' || value === 'LECTURER' || value.includes('dosen')) return 'dosen'
  if (value === 'staff' || value === 'STAFF' || value.includes('staf') || value.includes('pegawai')) return 'staf'
  if (value === 'student' || value === 'STUDENT' || value.includes('mahasiswa') || value.includes('mhs')) return 'mahasiswa'
  return raw
}

const extractItems = (payload: any): DptApiItem[] => {
  let items: any[] = []

  if (Array.isArray(payload)) {
    items = payload
  } else if (Array.isArray(payload?.items)) {
    items = payload.items
  } else if (Array.isArray(payload?.data?.items)) {
    items = payload.data.items
  } else if (Array.isArray(payload?.data)) {
    items = payload.data
  }

  // Filter out null/undefined items and items without required fields
  return items.filter(item =>
    item &&
    typeof item === 'object' &&
    (item.nim || item.voter_id || item.election_voter_id)
  )
}

const extractTotal = (payload: any, fallback: number) => {
  const rawTotal =
    payload?.pagination?.total_items ??
    payload?.data?.pagination?.total_items ??
    payload?.total_items ??
    payload?.data?.total_items ??
    payload?.total ??
    payload?.data?.total ??
    payload?.data?.total_eligible

  const numericTotal = typeof rawTotal === 'string' ? parseInt(rawTotal, 10) : rawTotal
  return Number.isFinite(numericTotal) ? (numericTotal as number) : fallback
}

const normalizeSemesterValue = (value?: string | number): string | undefined => {
  if (value === null || value === undefined) return undefined
  if (typeof value === 'number' && Number.isFinite(value)) return value.toString()
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed || /tidak\s+diisi/i.test(trimmed)) return undefined
    const digitMatch = trimmed.match(/(\d{1,2})/)
    if (digitMatch) return digitMatch[1]
    return trimmed
  }
  return undefined
}

export const mapDptItems = (raw: DptApiItem[]): DPTEntry[] =>
  raw.map((item) => {
    const voterType = mapVoterType(item.type || item.voter_type || item.category || item.role)
    const isStaff = voterType === 'staf'


    // For staff, faculty_name might contain study program data incorrectly
    // So we handle it specially
    let fakultas: string
    let prodi: string

    if (isStaff) {
      // Check if faculty_name looks like a study program (starts with "S1", "S2", "S3", etc.)
      const facultyLooksLikeStudyProgram = item.faculty_name && (
        item.faculty_name.startsWith('S1 ') ||
        item.faculty_name.startsWith('S2 ') ||
        item.faculty_name.startsWith('S3 ') ||
        item.faculty_name.startsWith('D3 ') ||
        item.faculty_name.startsWith('D4 ')
      )

      if (facultyLooksLikeStudyProgram) {
        // Faculty field contains study program data - treat it as department/role
        fakultas = '-'
        prodi = item.faculty_name || '-'
      } else if (item.faculty_name && item.faculty_name !== '-') {
        // Faculty field contains proper faculty name
        fakultas = item.faculty_name
        prodi = item.study_program_name || '-'
      } else {
        // No faculty data
        fakultas = '-'
        prodi = '-'
      }
    } else {
      // For students/lecturers, use normal mapping
      fakultas = item.faculty_name || item.faculty || '-'
      prodi = item.study_program_name || item.study_program || '-'
    }

    // Determine voting method (new API vs legacy)
    let votingMethod: VotingMethod
    if (item.voting_method) {
      votingMethod = mapVotingMethod(item.voting_method)
    } else if (typeof item.status === 'object' && item.status?.last_vote_channel) {
      votingMethod = mapVotingMethod(item.status.last_vote_channel)
    } else {
      votingMethod = '-'
    }

    // Determine voted_at timestamp
    const votedAt = item.voted_at || (typeof item.status === 'object' ? item.status?.last_vote_at : undefined)

    // Determine TPS ID
    const tpsId = item.tps_id ?? (typeof item.status === 'object' ? item.status?.last_tps_id : undefined)

    // Determine eligibility (new API uses status field directly)
    const isEligible = typeof item.status === 'object' ? (item.status?.is_eligible ?? true) : true

    // Get has_voted flag
    const hasVoted = item.has_voted ?? (typeof item.status === 'object' ? item.status?.has_voted : false) ?? false

    // Get election voter status if available
    let electionVoterStatus: ElectionVoterStatus | undefined
    if (item.election_voter_status) {
      electionVoterStatus = item.election_voter_status
    } else if (typeof item.status === 'string') {
      electionVoterStatus = item.status
    } else if (typeof item.status === 'object') {
      // If status is an object, map based on verified logic or eligibility
      // Assuming if they have an object status from election_voter, they are likely VERIFIED or VOTED unless specified
      if (hasVoted) electionVoterStatus = 'VOTED'
      else if (isEligible) electionVoterStatus = 'VERIFIED'
      else electionVoterStatus = 'PENDING'
    }

    const id = item.election_voter_id
      ? item.election_voter_id.toString()
      : `voter_${item.voter_id}`

    let cohortYearNumeric: number | undefined
    if (typeof item.cohort_year === 'number') {
      cohortYearNumeric = item.cohort_year
    } else if (typeof item.cohort_year === 'string' && item.cohort_year) {
      const parsed = Number.parseInt(item.cohort_year, 10)
      cohortYearNumeric = Number.isNaN(parsed) ? undefined : parsed
    }
    const fallbackSemester =
      typeof cohortYearNumeric === 'number'
        ? `${(new Date().getFullYear() - cohortYearNumeric) * 2 + 1}`
        : undefined
    const classLabelSemester = voterType === 'mahasiswa' ? item.class_label : undefined
    const semesterValue = normalizeSemesterValue(item.semester ?? classLabelSemester ?? fallbackSemester)

    const statusSuara = mapStatus(item)

    return {
      id,
      voterId: item.voter_id,
      nim: item.nim,
      nama: item.name,
      email: item.email,
      fakultas,
      fakultasCode: item.faculty_code,
      prodi,
      prodiCode: item.study_program_code,
      fakultasAsli: item.faculty_name || item.faculty || '',
      prodiAsli: item.study_program_name || item.study_program || '',
      angkatan: item.cohort_year ? item.cohort_year.toString() : '-',
      semester: semesterValue != null && semesterValue !== '' ? semesterValue.toString() : undefined,
      kelasLabel: item.class_label,
      akademik: mapAcademicStatus(item.academic_status),
      tipe: voterType,
      statusSuara,
      metodeVoting: votingMethod,
      waktuVoting: votedAt || undefined,
      tpsId: tpsId ?? undefined,
      isEligible,
      hasAccount: item.has_account,
      activationStatus: item.activation_status,
      hasVoted,
      isBlacklisted: item.is_blacklisted ?? false, // ← BARU
      electionVoterStatus,
      checkedInAt: item.checked_in_at ?? undefined,
      votedAt: item.voted_at ?? undefined,
      updatedAt: item.updated_at,
      digitalSignature: item.digital_signature_url ?? (typeof item.status === 'object' ? item.status?.digital_signature_url : null)
    }
  })

export const fetchAdminDpt = async (params: URLSearchParams, electionId: number = getActiveElectionId()): Promise<{ items: DPTEntry[]; total: number }> => {
  try {
    const timestamp = new Date().getTime()
    const primary = await apiRequest<any>(`/admin/elections/${electionId}/voters?${params.toString()}&_t=${timestamp}`)
    const rawItems = extractItems(primary)
    const items = mapDptItems(rawItems)
    return { items, total: extractTotal(primary, items.length) }
  } catch (err: any) {
    if (err?.status === 404 || err?.status === 500) {
      const fallback = await apiRequest<any>(`/admin/voters?${params.toString()}`)
      const items = mapDptItems(extractItems(fallback))
      return { items, total: extractTotal(fallback, items.length) }
    }
    throw err
  }
}

export const fetchAdminDptVoterById = async (electionVoterId: string, electionId: number = getActiveElectionId()): Promise<DPTEntry | null> => {
  try {
    const timestamp = new Date().getTime()

    // Check if this is a synthetic voter_X ID (meaning election_voter_id was missing)
    if (electionVoterId.startsWith('voter_')) {
      const voterId = electionVoterId.replace('voter_', '')
      // Try to find this voter via a lookup endpoint or list search
      // First, attempt to search by voter_id in the election voters list
      const searchParams = new URLSearchParams({ per_page: '1', page: '1' })
      const searchResponse = await apiRequest<any>(`/admin/elections/${electionId}/voters?${searchParams.toString()}&voter_id=${voterId}&_t=${timestamp}`)
      const items = extractItems(searchResponse)
      if (items.length > 0) {
        const mapped = mapDptItems(items)
        return mapped[0]
      }

      // Fallback: Try to get from base voters endpoint (if the API supports it)
      try {
        const voterResponse = await apiRequest<DptApiItem>(`/admin/voters/${voterId}?_t=${timestamp}`)
        const mappedItems = mapDptItems([voterResponse])
        return mappedItems[0]
      } catch {
        // If all fallbacks fail, return null
        return null
      }
    }

    // Standard path: Use the election_voter_id directly
    const response = await apiRequest<DptApiItem>(`/admin/elections/${electionId}/voters/${electionVoterId}?_t=${timestamp}`)
    const items = mapDptItems([response])
    return items[0]
  } catch (err: any) {
    if (err?.status === 404) {
      return null
    }
    throw err
  }
}

export type UpdateVoterPayload = {
  // Voter bio fields (legacy compatibility)
  name?: string
  faculty_name?: string
  study_program_name?: string
  cohort_year?: number
  semester?: number
  academic_status?: AcademicStatusAPI
  email?: string
  phone?: string
  is_eligible?: boolean
  voter_type?: string
  // New API: election_voter fields
  status?: 'PENDING' | 'VERIFIED' | 'REJECTED' | 'VOTED' | 'BLOCKED'
  voting_method?: 'ONLINE' | 'TPS'
  tps_id?: number | null
}

export const academicStatusToApi: Record<AcademicStatus, AcademicStatusAPI> = {
  aktif: 'ACTIVE',
  cuti: 'ON_LEAVE',
  nonaktif: 'INACTIVE',
}

// Helper functions for voter type mapping
export const mapFrontendToApiVoterType = (frontendType: 'mahasiswa' | 'dosen' | 'staf'): string => {
  switch (frontendType) {
    case 'mahasiswa': return 'STUDENT'
    case 'dosen': return 'LECTURER'
    case 'staf': return 'STAFF'
    default: return 'STUDENT'
  }
}

export const mapApiToFrontendVoterType = (apiType?: string): 'mahasiswa' | 'dosen' | 'staf' => {
  if (!apiType) return 'mahasiswa'
  switch (apiType.toUpperCase()) {
    case 'STUDENT': return 'mahasiswa'
    case 'LECTURER': return 'dosen'
    case 'STAFF': return 'staf'
    default: return 'mahasiswa'
  }
}

export type DptEditForm = {
  nama: string
  email: string
  fakultas: string
  prodi: string
  semester: string
  akademik: AcademicStatus
  tipe: 'mahasiswa' | 'dosen' | 'staf'
  metodeVoting: 'online' | 'tps'
  electionVoterStatus: ElectionVoterStatus
}

/** The edit form of a voter: stored values, never the display placeholder "-". */
export const toDptEditForm = (voter: DPTEntry): DptEditForm => ({
  nama: voter.nama,
  email: voter.email || '',
  fakultas: voter.fakultasAsli,
  prodi: voter.prodiAsli,
  semester: voter.semester || '',
  akademik: voter.akademik,
  tipe: (voter.tipe as DptEditForm['tipe']) || 'mahasiswa',
  metodeVoting: (voter.metodeVoting as DptEditForm['metodeVoting']) || 'online',
  electionVoterStatus: voter.electionVoterStatus || 'PENDING',
})

/** Only what the admin changed: a value sent back unchanged could overwrite the stored one with a derived one. */
export const buildVoterUpdate = (before: DptEditForm, after: DptEditForm, hasVoted: boolean): UpdateVoterPayload => {
  const changed = (key: keyof DptEditForm) => before[key] !== after[key]
  const payload: UpdateVoterPayload = {}
  if (changed('tipe')) payload.voter_type = mapFrontendToApiVoterType(after.tipe)
  if (changed('metodeVoting')) payload.voting_method = after.metodeVoting.toUpperCase() as 'ONLINE' | 'TPS'
  if (changed('electionVoterStatus')) payload.status = after.electionVoterStatus
  if (hasVoted) return payload
  if (changed('nama')) payload.name = after.nama
  if (changed('email')) payload.email = after.email
  if (changed('fakultas')) payload.faculty_name = after.fakultas
  if (changed('prodi')) payload.study_program_name = after.prodi
  const semester = Number.parseInt(after.semester, 10)
  if (after.tipe === 'mahasiswa' && changed('semester') && !Number.isNaN(semester)) payload.semester = semester
  // Sent only when changed: GRADUATED and DROPPED show as "nonaktif" and must stay what they are.
  if (after.tipe === 'mahasiswa' && changed('akademik')) payload.academic_status = academicStatusToApi[after.akademik]
  return payload
}

export const updateAdminDptVoter = async (
  electionVoterId: string,
  updates: UpdateVoterPayload,
  electionId: number = getActiveElectionId(),
): Promise<DPTEntry> => {
  const response = await apiRequest<DptApiItem>(`/admin/elections/${electionId}/voters/${electionVoterId}`, {
    method: 'PATCH',
    body: updates,
  })
  const items = mapDptItems([response])
  return items[0]
}

export const deleteAdminDptVoter = async (electionVoterId: string, electionId: number = getActiveElectionId()): Promise<void> => {
  await apiRequest<void>(`/admin/elections/${electionId}/voters/${electionVoterId}`, {
    method: 'DELETE',
  })
}

/**
 * Add/Update voter (Upsert)
 * POST /admin/elections/{electionID}/voters
 */
export const upsertVoter = async (
  data: UpsertVoterRequest,
  electionId: number = getActiveElectionId()
): Promise<UpsertVoterResponse> => {
  const response = await apiRequest<{ data: UpsertVoterResponse }>(
    `/admin/elections/${electionId}/voters`,
    {
      method: 'POST',
      body: data,
    }
  )
  return response.data || response as any
}

/**
 * Export DPT to CSV
 * GET /admin/elections/{electionID}/voters/export
 */
export const exportDptCsv = async (
  filters?: URLSearchParams,
  electionId: number = getActiveElectionId()
): Promise<Blob> => {
  const { blob } = await apiFetchBlob(`/admin/elections/${electionId}/voters/export`, {
    query: filters,
    errorMessage: 'Export failed',
  })
  return blob
}
