export type VotingStatus = 'not_started' | 'open' | 'closed' | 'voted'

export type Candidate = {
  id: number
  nomorUrut: number
  nama: string
  fakultas: string
  prodi: string
  angkatan: string
  foto: string
  tagline?: string
  visi?: string
  misi?: string[]
}

export type CandidateProgram = {
  id: number
  title: string
  description: string
}

export type CandidateExperience = {
  tahun: string
  posisi: string
  detail: string
}

export type CandidateCampaign = {
  videoUrl: string
  posterUrl: string
  pdfUrl: string
}

export type CandidateDetail = Candidate & {
  tagline: string
  verified: boolean
  visi: string
  misi: string[]
  programKerja: CandidateProgram[]
  pengalaman: CandidateExperience[]
  kampanye: CandidateCampaign
}

export type MahasiswaProfile = {
  nama: string
  nim: string
}

export type VoterProfile = MahasiswaProfile & {
  fakultas?: string
  prodi?: string
}
