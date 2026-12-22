import type { BrandingSettings, ElectionStatus, TimelineStage } from '../types/electionSettings'

export const electionStatusOptions: { value: ElectionStatus; label: string }[] = [
  { value: 'pendaftaran', label: 'Pendaftaran Kandidat' },
  { value: 'pemeriksaan', label: 'Pemeriksaan Berkas' },
  { value: 'kampanye', label: 'Kampanye' },
  { value: 'masa_tenang', label: 'Masa Tenang' },
  { value: 'voting_dibuka', label: 'Voting Dibuka' },
  { value: 'voting_ditutup', label: 'Voting Ditutup' },
  { value: 'rekapitulasi', label: 'Rekapitulasi' },
  { value: 'selesai', label: 'Selesai' },
]

/** The stages without dates: the schedule comes from the server. */
export const emptyTimeline: TimelineStage[] = [
  { id: 'pendaftaran', label: 'Pendaftaran', start: '', end: '' },
  { id: 'pemeriksaan', label: 'Verifikasi Berkas', start: '', end: '' },
  { id: 'kampanye', label: 'Kampanye', start: '', end: '' },
  { id: 'masa_tenang', label: 'Masa Tenang', start: '', end: '' },
  { id: 'voting_dibuka', label: 'Voting', start: '', end: '' },
  { id: 'rekapitulasi', label: 'Rekapitulasi', start: '', end: '' },
]

export const BRANDING_STORAGE_KEY = 'pemira-branding'

export const initialBranding: BrandingSettings = {
  primaryLogo: '/images/logo kpu.png',
  secondaryLogo: '/images/Logo UNIWA.png',
}
