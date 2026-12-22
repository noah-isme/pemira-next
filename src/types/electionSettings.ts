export type ElectionStatus =
  | 'pendaftaran'
  | 'pemeriksaan'
  | 'kampanye'
  | 'masa_tenang'
  | 'voting_dibuka'
  | 'voting_ditutup'
  | 'rekapitulasi'
  | 'selesai'

export type VotingMode = 'online' | 'tps' | 'hybrid'

export type TimelineStage = {
  id: ElectionStatus | 'verifikasi' | 'voting'
  label: string
  start: string
  end: string
}

export type BrandingSettings = {
  primaryLogo?: string
  secondaryLogo?: string
}
