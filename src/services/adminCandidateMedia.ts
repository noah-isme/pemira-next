import { getActiveElectionId } from '../state/activeElection'
import type { CandidateMediaSlot } from '../types/candidateAdmin'
import { apiFetch, apiFetchBlob, orNullOn404 } from '../utils/apiClient'

const objectUrlOrNull = (r: { blob: Blob } | null): string | null => (r ? URL.createObjectURL(r.blob) : null)

export const fetchCandidateProfileMedia = async (candidateId: string | number): Promise<string | null> => {
  const r = await orNullOn404(apiFetchBlob(`/admin/candidates/${candidateId}/media/profile`, { errorMessage: 'Gagal mengambil foto profil kandidat' }))
  return objectUrlOrNull(r)
}

export const fetchPublicCandidateProfileMedia = async (candidateId: string | number): Promise<string | null> => {
  const electionId = getActiveElectionId()
  const r = await orNullOn404(
    apiFetchBlob(`/elections/${electionId}/candidates/${candidateId}/media/profile`, {
      query: { t: Date.now() },
      errorMessage: 'Gagal mengambil foto profil kandidat',
    }),
  )
  return objectUrlOrNull(r)
}

export const uploadCandidateProfileMedia = async (
  candidateId: string | number,
  file: File,
): Promise<{ id: string; content_type: string; size: number }> => {
  const formData = new FormData()
  formData.append('file', file)
  return apiFetch<{ id: string; content_type: string; size: number }>(`/admin/candidates/${candidateId}/media/profile`, {
    method: 'POST',
    form: formData,
    errorMessage: 'Gagal mengunggah foto profil',
  })
}

export const deleteCandidateProfileMedia = async (candidateId: string | number): Promise<void> => {
  await orNullOn404(apiFetch<unknown>(`/admin/candidates/${candidateId}/media/profile`, { method: 'DELETE', errorMessage: 'Gagal menghapus foto profil' }))
}

export const uploadCandidateMedia = async (
  candidateId: string | number,
  slot: CandidateMediaSlot,
  file: File,
): Promise<{ id: string; slot: CandidateMediaSlot; content_type: string; size: number }> => {
  const formData = new FormData()
  formData.append('file', file)
  formData.append('slot', slot)
  return apiFetch<{ id: string; slot: CandidateMediaSlot; content_type: string; size: number }>(`/admin/candidates/${candidateId}/media`, {
    method: 'POST',
    form: formData,
    errorMessage: 'Gagal mengunggah media',
  })
}

export const fetchCandidateMediaFile = async (candidateId: string | number, mediaId: string): Promise<string | null> => {
  const r = await orNullOn404(apiFetchBlob(`/admin/candidates/${candidateId}/media/${mediaId}`, { errorMessage: 'Gagal mengambil media kandidat' }))
  return objectUrlOrNull(r)
}

export const deleteCandidateMedia = async (candidateId: string | number, mediaId: string): Promise<void> => {
  await orNullOn404(apiFetch<unknown>(`/admin/candidates/${candidateId}/media/${mediaId}`, { method: 'DELETE', errorMessage: 'Gagal menghapus media kandidat' }))
}
