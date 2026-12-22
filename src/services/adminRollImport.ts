import { apiFetch, apiFetchBlob, apiFetchResponse, isApiError } from '../utils/apiClient'

/** The voter roll import as the wizard drives it (docs/import-format.md, "Endpoints"). */
export type RejectedRow = { row: number; nim: string; reasons: string[] }

export type ImportReport = {
  content_hash: string
  summary: {
    total_rows: number
    new_voters: number
    /** Of the new ones: known from another election, and those of them whose shared data changes. */
    known_voters: number
    overwritten_voters: number
    updated_voters: number
    unchanged_voters: number
    new_accounts: number
    superseded_rows: number
    rejected_rows: number
  }
  superseded_rows: number[]
  rejected_rows: RejectedRow[]
  /** The text of every reason code used in `rejected_rows`. */
  reasons: Record<string, string>
  warnings: {
    ignored_columns: string[]
    multiline_rows: number[]
    unknown_faculties: string[]
    unknown_study_programs: string[]
    voter_type_kept: number[]
  }
}

type ListedVoter = { row: number; nim: string; name: string; voter_type: string }
export type NewVoter = ListedVoter & { known: boolean }
/** Old and new value per field. */
export type ChangedVoter = ListedVoter & { changes: Record<string, [string | number | null, string | number | null]> }

/** The lists hold the first voters only; the counts in `summary` are complete. */
export type ImportPreview = ImportReport & {
  new_voters: NewVoter[]
  overwritten_voters: ChangedVoter[]
  updated_voters: ChangedVoter[]
}

type UploadTarget = { path: string; upload_url: string; method: 'PUT'; content_type: string; max_bytes: number }

const base = (electionId: number) => `/admin/elections/${electionId}/voters/import`

export const fetchImportTemplate = async (electionId: number): Promise<Blob> =>
  (await apiFetchBlob(`${base(electionId)}/template`, { errorMessage: 'Template gagal diunduh.' })).blob

const tooLarge = (maxBytes: number) =>
  new Error(`Ukuran berkas melebihi ${Math.floor(maxBytes / 1024 / 1024)} MB. Bagi menjadi beberapa berkas: impor tidak pernah menghapus pemilih.`)

/**
 * Sends the file from the browser straight to storage and returns its path there. The content type is the one the
 * server names: a browser may call a .csv a spreadsheet, which the bucket refuses.
 */
export const uploadRollFile = async (electionId: number, file: File): Promise<string> => {
  const target = (await apiFetch<{ data: UploadTarget }>(`${base(electionId)}/upload-url`, { method: 'POST' })).data
  if (file.size > target.max_bytes) throw tooLarge(target.max_bytes)
  try {
    await apiFetchResponse(target.upload_url, { method: target.method, headers: { 'Content-Type': target.content_type }, body: file })
  } catch (e) {
    // The storage service answers in English.
    if (isApiError(e) && (e.status === 413 || e.code === 'EntityTooLarge')) throw tooLarge(target.max_bytes)
    throw new Error('Berkas gagal dikirim ke penyimpanan. Periksa koneksi lalu coba lagi. Jika berkas baru saja diubah, pilih ulang berkasnya.')
  }
  return target.path
}

export const previewRollImport = async (electionId: number, path: string): Promise<ImportPreview> =>
  (await apiFetch<{ data: ImportPreview }>(`${base(electionId)}/preview`, { method: 'POST', json: { path } })).data

/** Imports the previewed file. The upload is gone afterwards, whatever the answer: a retry starts with a new upload. */
export const commitRollImport = async (electionId: number, path: string, contentHash: string): Promise<ImportReport> =>
  (await apiFetch<{ data: ImportReport }>(`${base(electionId)}/commit`, { method: 'POST', json: { path, content_hash: contentHash } })).data
