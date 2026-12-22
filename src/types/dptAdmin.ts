export type VoterStatus = 'belum' | 'sudah' | 'blacklist'

export type AcademicStatus = 'aktif' | 'cuti' | 'nonaktif'

export type VotingMethod = 'online' | 'tps' | '-' | string

// New API: Election voter status
export type ElectionVoterStatus = 'PENDING' | 'VERIFIED' | 'REJECTED' | 'VOTED' | 'BLOCKED'

// Whether the voter has set a password, or holds a code to do so
export type ActivationStatus = 'ACTIVE' | 'CODE_ISSUED' | 'NO_CODE' | 'NO_ACCOUNT'

// New API: Voter type (backend format)
export type VoterType = 'STUDENT' | 'LECTURER' | 'STAFF'

// New API: Academic status (backend format)
export type AcademicStatusAPI = 'ACTIVE' | 'GRADUATED' | 'ON_LEAVE' | 'DROPPED' | 'INACTIVE'

export type DPTEntry = {
  id: string // election_voter_id from new API
  voterId?: number // voter_id for reference
  nim: string
  nama: string
  email?: string
  fakultas: string
  fakultasCode?: string
  prodi: string
  prodiCode?: string
  // As stored, empty when there is none (fakultas and prodi carry display placeholders)
  fakultasAsli: string
  prodiAsli: string
  angkatan: string
  semester?: string
  tipe?: 'mahasiswa' | 'dosen' | 'staf' | string
  kelasLabel?: string
  akademik: AcademicStatus
  statusSuara: VoterStatus
  metodeVoting: VotingMethod
  waktuVoting?: string
  tpsId?: number
  isEligible: boolean
  hasAccount?: boolean
  hasVoted?: boolean
  activationStatus?: ActivationStatus // in the list only
  // New API fields
  electionVoterStatus?: ElectionVoterStatus
  isBlacklisted?: boolean // ← BARU
  checkedInAt?: string | null
  votedAt?: string | null
  updatedAt?: string
  digitalSignature?: string | null // URL to signature image in Supabase Storage
}
