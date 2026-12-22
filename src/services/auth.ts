import { apiRequest } from '../utils/apiClient'

export type AuthUserProfile = {
  name?: string
  faculty_name?: string
  study_program_name?: string
  cohort_year?: number
  semester?: string
  department_name?: string
  unit_name?: string
  position?: string
}

export type AuthUser = {
  id: number
  username: string
  role: string
  voter_id?: number
  profile?: AuthUserProfile
}

/** Activates an account or resets its password with a code from the committee. */
export const setPassword = (identifier: string, code: string, newPassword: string) =>
  apiRequest<{ data: { success: boolean; message: string } }>('/auth/set-password', {
    method: 'POST',
    body: { identifier, code, new_password: newPassword },
  })

export const fetchAuthMe = (options?: { signal?: AbortSignal }) => {
  return apiRequest<AuthUser>('/auth/me', { signal: options?.signal })
}
