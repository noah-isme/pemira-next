import type { QuickAction } from '../types/admin'

export const quickActions: QuickAction[] = [
  { id: 'candidates', label: 'Kelola Kandidat', description: 'Tambah / edit kandidat serta dokumen', href: '/admin/kandidat', icon: 'users' },
  { id: 'monitoring', label: 'Monitoring Live', description: 'Pantau suara dan log TPS realtime', href: '/admin/monitoring', icon: 'satellite' },
  { id: 'tps', label: 'Kelola TPS', description: 'Pantau status dan panitia TPS', href: '/admin/tps', icon: 'building' },
  { id: 'schedule', label: 'Jadwal & Mode Voting', description: 'Atur timeline pemilu', href: '/admin/pengaturan', icon: 'calendar' },
]
