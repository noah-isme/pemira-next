const labels: Record<string, string> = {
  DRAFT: 'Pemilu disiapkan',
  REGISTRATION: 'Pendaftaran kandidat',
  REGISTRATION_OPEN: 'Pendaftaran kandidat',
  VERIFICATION: 'Verifikasi berkas',
  CAMPAIGN: 'Masa kampanye',
  QUIET_PERIOD: 'Masa tenang',
  VOTING: 'Voting dibuka',
  VOTING_OPEN: 'Voting dibuka',
  VOTING_CLOSED: 'Voting ditutup',
  RECAPITULATION: 'Rekapitulasi hasil',
  RECAP: 'Rekapitulasi hasil',
  CLOSED: 'Pemilu selesai',
  ARCHIVED: 'Arsip',
}

/** What the public pages call the phase an election is in: the phase the server calculated, else its status. */
export const electionPhaseLabel = (election: { current_phase?: string; status?: string }): string =>
  labels[election.current_phase ?? election.status ?? ''] ?? 'Pemilu aktif'
