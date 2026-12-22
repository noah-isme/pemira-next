import { getActiveElectionId } from '../state/activeElection'
import { apiFetch, apiFetchResponse, apiRequest, orNullOn404 } from '../utils/apiClient'

export type BrandingMetadata = {
  primary_logo_id: string | null
  secondary_logo_id: string | null
  updated_at?: string
  updated_by?: {
    id: number
    username: string
  } | null
}

export const fetchBranding = async (electionId: number = getActiveElectionId()): Promise<BrandingMetadata> => {
  return apiRequest<BrandingMetadata>(`/admin/elections/${electionId}/branding`)
}

export const fetchBrandingLogo = async (slot: 'primary' | 'secondary', electionId: number = getActiveElectionId()): Promise<string | null> => {
  // The API redirects to the stored file; the final URL is what the page shows.
  const response = await orNullOn404(
    apiFetchResponse(`/admin/elections/${electionId}/branding/logo/${slot}`, { redirect: 'follow', errorMessage: `Gagal mengambil logo ${slot}` }),
  )
  return response ? response.url : null
}

export const uploadBrandingLogo = async (
  slot: 'primary' | 'secondary',
  file: File,
  electionId: number = getActiveElectionId(),
): Promise<{ id: string; content_type: string; size: number }> => {
  const formData = new FormData()
  formData.append('file', file)
  return apiFetch<{ id: string; content_type: string; size: number }>(`/admin/elections/${electionId}/branding/logo/${slot}`, {
    method: 'POST',
    form: formData,
    errorMessage: `Gagal mengunggah logo ${slot}`,
  })
}

export const deleteBrandingLogo = async (slot: 'primary' | 'secondary', electionId: number = getActiveElectionId()): Promise<BrandingMetadata> => {
  const result = await orNullOn404(
    apiFetch<BrandingMetadata>(`/admin/elections/${electionId}/branding/logo/${slot}`, {
      method: 'DELETE',
      errorMessage: `Gagal menghapus logo ${slot}`,
    }),
  )
  return result ?? { primary_logo_id: null, secondary_logo_id: null }
}
