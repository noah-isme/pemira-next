import { useState } from 'react'
import type { JSX, ReactNode } from 'react'
import { useNavigate } from '@/router/compat'
import AdminLayout from '../components/admin/AdminLayout'
import { usePopup } from '../components/Popup'
import { useActiveElection } from '../hooks/useActiveElection'
import {
  commitRollImport,
  fetchImportTemplate,
  previewRollImport,
  uploadRollFile,
  type ChangedVoter,
  type ImportPreview,
  type ImportReport,
  type NewVoter,
} from '../services/adminRollImport'
import { isApiError } from '../utils/apiClient'
import '../styles/AdminDPT.css'

type Stage = { step: 1 } | { step: 2; path: string; preview: ImportPreview } | { step: 3; result: ImportReport }

const STEPS = ['Pilih Berkas', 'Pratinjau', 'Hasil Impor']
const FIELD_LABELS: Record<string, string> = {
  name: 'Nama',
  email: 'Email',
  phone: 'Telepon',
  faculty_code: 'Kode fakultas',
  faculty_name: 'Fakultas',
  study_program_code: 'Kode program studi',
  study_program_name: 'Program studi',
  cohort_year: 'Angkatan',
}
/** Rejected rows are added to the page this many at a time: a file can have 20,000. */
const ROWS_PER_PAGE = 500

const count = (n: number) => n.toLocaleString('id-ID')
const messageOf = (e: unknown, fallback: string) => (e instanceof Error && !(e instanceof TypeError) ? e.message : fallback)

/** Why a commit gave no result, and what to do. Only a refusal, or IMPORT_BUSY, says that nothing was imported. */
function commitFailure(e: unknown): string {
  if (isApiError(e) && e.code === 'IMPORT_BUSY') return `${e.message}${e.retryAfter ? ` Coba lagi setelah ${e.retryAfter} detik.` : ''}`
  if (isApiError(e) && e.status < 500) return e.message
  return 'Hasil impor belum diketahui karena jawaban server tidak diterima. Unggah dan periksa berkas yang sama lagi: pemilih yang sudah masuk akan terhitung "tidak berubah", dan mengimpornya dua kali aman.'
}

const Summary = ({ report }: { report: ImportReport }): JSX.Element => {
  const s = report.summary
  const items: [string, number][] = [
    ['Baris data', s.total_rows],
    ['Pemilih baru', s.new_voters],
    ['Data diperbarui', s.updated_voters],
    ['Tidak berubah', s.unchanged_voters],
    ['Baris digantikan', s.superseded_rows],
    ['Baris ditolak', s.rejected_rows],
  ]
  return (
    <>
      <dl className="import-summary">
        {items.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{count(value)}</dd>
          </div>
        ))}
      </dl>
      {s.known_voters > 0 && <p>{count(s.known_voters)} dari pemilih baru sudah dikenal dari pemilu lain dan memakai akun yang sama.</p>}
    </>
  )
}

const RowNumbers = ({ rows }: { rows: number[] }) => <div className="import-rows">Baris {rows.join(', ')}</div>

/** What needs a decision before the import, or a check after it. */
const Notices = ({ report, overwritten }: { report: ImportReport; overwritten?: ChangedVoter[] }): JSX.Element => {
  const { multiline_rows: multiline } = report.warnings
  const n = report.summary.overwritten_voters
  return (
    <>
      {multiline.length > 0 && (
        <section className="import-notice" aria-label="Baris dengan ganti baris di dalam sel">
          <h3>{count(multiline.length)} baris memuat ganti baris di dalam sel</h3>
          <p>
            Tanda kutip yang tidak berpasangan dapat menyatukan beberapa baris menjadi satu sel, sehingga pemilih di dalamnya hilang tanpa ditolak. Periksa
            baris ini di berkas asli.
          </p>
          <RowNumbers rows={multiline} />
        </section>
      )}
      {n > 0 && (
        <section className="import-notice" aria-label="Data pemilih dari pemilu lain yang ditimpa">
          <h3>
            Data {count(n)} pemilih dari pemilu lain {overwritten ? 'akan ditimpa' : 'ditimpa'}
          </h3>
          <p>Data diri pemilih dipakai bersama oleh semua pemilu. Perubahan ini juga tampil di pemilu lain tersebut.</p>
          {overwritten && <ChangedVoters voters={overwritten} total={n} />}
        </section>
      )}
    </>
  )
}

const Listed = ({ shown, total }: { shown: number; total: number }) =>
  shown < total ? (
    <p>
      Menampilkan {count(shown)} pertama dari {count(total)}.
    </p>
  ) : null

const Table = ({ head, children }: { head: string[]; children: ReactNode }): JSX.Element => (
  <div className="table-wrapper">
    <table>
      <thead>
        <tr>
          {head.map((h) => (
            <th key={h} scope="col">
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>{children}</tbody>
    </table>
  </div>
)

const ChangedVoters = ({ voters, total }: { voters: ChangedVoter[]; total: number }): JSX.Element => (
  <>
    <Listed shown={voters.length} total={total} />
    <Table head={['Baris', 'NIM/NIDN/NIP', 'Nama', 'Perubahan']}>
      {voters.map((v) => (
        <tr key={v.row}>
          <td>{v.row}</td>
          <td>{v.nim}</td>
          <td>{v.name}</td>
          <td>
            {Object.entries(v.changes).map(([field, [before, after]]) => (
              <div key={field}>
                {FIELD_LABELS[field] ?? field}: {before ?? '(kosong)'} → {after ?? '(kosong)'}
              </div>
            ))}
          </td>
        </tr>
      ))}
    </Table>
  </>
)

const NewVoters = ({ voters, total }: { voters: NewVoter[]; total: number }): JSX.Element => (
  <>
    <Listed shown={voters.length} total={total} />
    <Table head={['Baris', 'NIM/NIDN/NIP', 'Nama', 'Tipe', 'Keterangan']}>
      {voters.map((v) => (
        <tr key={v.row}>
          <td>{v.row}</td>
          <td>{v.nim}</td>
          <td>{v.name}</td>
          <td>{v.voter_type}</td>
          <td>{v.known ? 'Dikenal dari pemilu lain' : '-'}</td>
        </tr>
      ))}
    </Table>
  </>
)

const RejectedRows = ({ report }: { report: ImportReport }): JSX.Element | null => {
  const [shown, setShown] = useState(ROWS_PER_PAGE)
  const rows = report.rejected_rows
  if (rows.length === 0) return null
  return (
    <section aria-label="Baris yang ditolak">
      <h3>{count(rows.length)} baris ditolak</h3>
      <p>Baris ini tidak diimpor. Perbaiki di berkas asli, lalu impor lagi; pemilih yang sudah masuk tidak akan digandakan.</p>
      <Table head={['Baris', 'NIM/NIDN/NIP', 'Alasan']}>
        {rows.slice(0, shown).map((r) => (
          <tr key={r.row}>
            <td>{r.row}</td>
            <td>{r.nim || '-'}</td>
            <td>
              {r.reasons.map((code) => (
                <div key={code}>{report.reasons[code] ?? code}</div>
              ))}
            </td>
          </tr>
        ))}
      </Table>
      {shown < rows.length && (
        <button className="btn-outline" type="button" onClick={() => setShown((n) => n + ROWS_PER_PAGE)}>
          Tampilkan lebih banyak ({count(rows.length - shown)} baris lagi)
        </button>
      )}
    </section>
  )
}

/** The rest of what the server noticed. */
const Remarks = ({ report }: { report: ImportReport }): JSX.Element | null => {
  const w = report.warnings
  const lines: [string, string[] | number[]][] = [
    ['Kolom yang diabaikan', w.ignored_columns],
    ['Fakultas atau unit yang tidak ada di data master (disimpan tanpa kode)', w.unknown_faculties],
    ['Program studi yang tidak ada di data master (disimpan tanpa kode)', w.unknown_study_programs],
    ['Baris dengan voter_type berbeda dari yang tersimpan (tipe lama dipertahankan)', w.voter_type_kept],
    ['Baris yang digantikan baris lain dengan nim yang sama di bawahnya', report.superseded_rows],
  ]
  const used = lines.filter(([, values]) => values.length > 0)
  if (used.length === 0) return null
  return (
    <section aria-label="Catatan">
      <h3>Catatan</h3>
      <div className="import-rows">
        <ul>
          {used.map(([label, values]) => (
            <li key={label}>
              {label}: {values.join(', ')}
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}

/** Choose a file, check the preview, confirm, see the result. The server decides everything; nothing is imported before the confirmation. */
const ImportWizard = ({ electionId, electionName }: { electionId: number; electionName: string }): JSX.Element => {
  const navigate = useNavigate()
  const { showPopup } = usePopup()
  const [stage, setStage] = useState<Stage>({ step: 1 })
  const [file, setFile] = useState<File | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const downloadTemplate = async () => {
    setError(null)
    try {
      const url = URL.createObjectURL(await fetchImportTemplate(electionId))
      const a = document.createElement('a')
      a.href = url
      a.download = 'template-dpt.csv'
      a.click()
      URL.revokeObjectURL(url)
    } catch (e) {
      setError(messageOf(e, 'Template gagal diunduh.'))
    }
  }

  const check = async () => {
    if (!file) return
    setError(null)
    setBusy('Mengunggah berkas...')
    try {
      const path = await uploadRollFile(electionId, file)
      setBusy('Memeriksa berkas...')
      setStage({ step: 2, path, preview: await previewRollImport(electionId, path) })
    } catch (e) {
      setError(messageOf(e, 'Berkas gagal diperiksa. Periksa koneksi lalu coba lagi.'))
    } finally {
      setBusy(null)
    }
  }

  const commit = async (path: string, preview: ImportPreview) => {
    const s = preview.summary
    const go = await showPopup({
      title: 'Konfirmasi Impor DPT',
      message: [
        `Impor ke ${electionName}: ${count(s.new_voters)} pemilih baru dan ${count(s.updated_voters)} pembaruan data?`,
        s.overwritten_voters > 0 && `Data ${count(s.overwritten_voters)} pemilih dari pemilu lain akan ditimpa.`,
        preview.warnings.multiline_rows.length > 0 && `${count(preview.warnings.multiline_rows.length)} baris memuat ganti baris di dalam sel. Pastikan sudah diperiksa.`,
        s.rejected_rows > 0 && `${count(s.rejected_rows)} baris yang ditolak tidak diimpor.`,
      ]
        .filter(Boolean)
        .join('\n\n'),
      type: 'warning',
      confirmText: 'Ya, Impor',
      cancelText: 'Batal',
    })
    if (!go) return
    setError(null)
    setBusy('Mengimpor pemilih...')
    try {
      setStage({ step: 3, result: await commitRollImport(electionId, path, preview.content_hash) })
      setFile(null)
    } catch (e) {
      // The upload is gone: back to the first step, where the same file can be sent again.
      setError(commitFailure(e))
      setStage({ step: 1 })
    } finally {
      setBusy(null)
    }
  }

  const restart = () => {
    setStage({ step: 1 })
    setFile(null)
    setError(null)
  }

  return (
    <>
      <div className="import-steps">
        {STEPS.map((label, i) => (
          <div key={label} className={`step ${stage.step > i ? 'active' : ''}`} aria-current={stage.step === i + 1 ? 'step' : undefined}>
            <span>{i + 1}</span> {label}
          </div>
        ))}
      </div>

      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      <p role="status">{busy}</p>

      {stage.step === 1 && (
        <section className="card">
          <h2>Pilih Berkas</h2>
          <p>
            Berkas CSV UTF-8, paling besar 10 MB dan 20.000 baris. Kolom wajib: nim, name, faculty, study_program, cohort_year. Kolom opsional: email, phone,
            voter_type. Atur kolom nim sebagai teks agar angka nol di depan tidak hilang.
          </p>
          <p>Impor menambah dan memperbarui pemilih; pemilih yang tidak ada di berkas tidak dihapus.</p>
          <button className="btn-link" type="button" onClick={() => void downloadTemplate()}>
            Unduh Template CSV
          </button>
          <div className="form-field">
            <label htmlFor="roll-file">Berkas CSV</label>
            <input
              id="roll-file"
              type="file"
              accept=".csv,text/csv"
              disabled={busy !== null}
              // Without this, choosing the same file again after correcting it changes nothing.
              onClick={(e) => {
                e.currentTarget.value = ''
              }}
              onChange={(e) => {
                setFile(e.target.files?.[0] ?? null)
                setError(null)
              }}
            />
          </div>
          {file && <p>Berkas dipilih: {file.name}</p>}
          <div className="form-actions">
            <button className="btn-outline" type="button" disabled={busy !== null} onClick={() => navigate('/admin/dpt')}>
              Batal
            </button>
            <button className="btn-primary" type="button" disabled={!file || busy !== null} onClick={() => void check()}>
              Unggah dan Periksa
            </button>
          </div>
        </section>
      )}

      {stage.step === 2 && <Preview preview={stage.preview} fileName={file?.name ?? ''} busy={busy !== null} onBack={restart} onCommit={() => void commit(stage.path, stage.preview)} />}

      {stage.step === 3 && (
        <section className="card">
          <h2>Hasil Impor</h2>
          <p>Impor ke {electionName} selesai.</p>
          <Summary report={stage.result} />
          <Notices report={stage.result} />
          {stage.result.summary.new_accounts > 0 && (
            <section className="import-notice" aria-label="Kode aktivasi">
              <h3>{count(stage.result.summary.new_accounts)} akun baru belum aktif</h3>
              <p>Pemilih baru dapat masuk dan memilih setelah mengaktifkan akunnya dengan kode aktivasi. Terbitkan kodenya di halaman daftar pemilih.</p>
              <button className="btn-primary" type="button" onClick={() => navigate('/admin/dpt')}>
                Lanjut ke Kode Aktivasi
              </button>
            </section>
          )}
          <RejectedRows report={stage.result} />
          <Remarks report={stage.result} />
          <div className="form-actions">
            <button className="btn-outline" type="button" onClick={restart}>
              Impor Berkas Lain
            </button>
            <button className="btn-outline" type="button" onClick={() => navigate('/admin/dpt')}>
              Lihat Daftar Pemilih
            </button>
          </div>
        </section>
      )}
    </>
  )
}

const Preview = ({ preview, fileName, busy, onBack, onCommit }: { preview: ImportPreview; fileName: string; busy: boolean; onBack: () => void; onCommit: () => void }): JSX.Element => {
  const s = preview.summary
  const nothing = s.new_voters + s.updated_voters + s.new_accounts === 0
  return (
    <section className="card">
      <h2>Pratinjau</h2>
      <p>
        Isi {fileName}. <strong>Belum ada yang diimpor.</strong>
      </p>
      <Summary report={preview} />
      <Notices report={preview} overwritten={preview.overwritten_voters} />
      <RejectedRows report={preview} />
      <Remarks report={preview} />
      {s.updated_voters > 0 && (
        <details>
          <summary>Pemilih yang datanya diperbarui ({count(s.updated_voters)})</summary>
          <p>Data diri dipakai bersama oleh semua pemilu yang diikuti pemilih.</p>
          <ChangedVoters voters={preview.updated_voters} total={s.updated_voters} />
        </details>
      )}
      {s.new_voters > 0 && (
        <details>
          <summary>Pemilih baru ({count(s.new_voters)})</summary>
          <NewVoters voters={preview.new_voters} total={s.new_voters} />
        </details>
      )}
      {nothing && <p>Tidak ada yang perlu diimpor dari berkas ini.</p>}
      <div className="form-actions">
        <button className="btn-outline" type="button" disabled={busy} onClick={onBack}>
          Pilih Berkas Lain
        </button>
        <button className="btn-primary" type="button" disabled={busy || nothing} onClick={onCommit}>
          Impor Sekarang
        </button>
      </div>
    </section>
  )
}

const AdminDPTImport = (): JSX.Element => {
  const navigate = useNavigate()
  const { activeElectionId, elections } = useActiveElection()
  const electionName = elections.find((e) => e.id === activeElectionId)?.name ?? `pemilu #${activeElectionId}`

  return (
    <AdminLayout title="Import DPT">
      <div className="admin-dpt-page">
        <div className="page-header">
          <div>
            <h1>Import DPT</h1>
            <p>Impor data pemilih dari berkas CSV ke {electionName}.</p>
          </div>
          <button className="btn-link" type="button" onClick={() => navigate('/admin/dpt')}>
            × Tutup
          </button>
        </div>
        {/* A preview belongs to one election: another active election starts over. */}
        {activeElectionId > 0 && <ImportWizard key={activeElectionId} electionId={activeElectionId} electionName={electionName} />}
      </div>
    </AdminLayout>
  )
}

export default AdminDPTImport
