import type { CheckinItem, CheckinState } from '../../types/tpsPanel'

export const STATE_LABELS: Record<CheckinState, string> = {
  PENDING: 'Menunggu persetujuan',
  APPROVED: 'Boleh memilih',
  USED: 'Sudah memilih',
  REJECTED: 'Ditolak',
  EXPIRED: 'Kedaluwarsa',
  CANCELLED: 'Dibatalkan',
}

const CLASS: Record<CheckinState, string> = {
  PENDING: 'belum',
  APPROVED: 'sedang',
  USED: 'sudah',
  REJECTED: 'ditolak',
  EXPIRED: 'dibatalkan',
  CANCELLED: 'dibatalkan',
}

export const CheckinStatus = ({ state }: { state: CheckinState }): JSX.Element => <span className={`status-pill ${CLASS[state]}`}>{STATE_LABELS[state]}</span>

const format = (options: Intl.DateTimeFormatOptions) => {
  const formatter = new Intl.DateTimeFormat('id-ID', { ...options, hour12: false, timeZone: 'Asia/Jakarta' })
  return (iso: string | null | undefined): string => (iso ? formatter.format(new Date(iso)) : '-')
}
export const timeText = format({ hour: '2-digit', minute: '2-digit', second: '2-digit' })
export const dateTimeText = format({ day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' })

export const programText = ({ faculty, study_program: program }: CheckinItem['voter']): string => [program, faculty].filter(Boolean).join(', ') || '-'
