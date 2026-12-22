import { useCallback, useEffect, useState } from 'react'
import type { JSX } from 'react'
import {
  countLiveCodes,
  countWithoutCode,
  issueActivationCodes,
  listActivationBatches,
  revokeActivationCodes,
  type ActivationBatch,
  type BatchSummary,
  type CodeFilter,
  type RevokeTarget,
} from '../../services/adminActivationCodes'
import { useUnsaved } from '../../hooks/useUnsaved'
import { fetchFaculties } from '../../services/meta'
import { activationCsv } from '../../utils/activationCsv'
import { isApiError } from '../../utils/apiClient'
import { usePopup } from '../Popup'
import ActivationCards from './ActivationCards'

const messageOf = (e: unknown, fallback: string) => (isApiError(e) ? e.message : fallback)

/** Issues, prints, exports, lists and revokes activation codes. The codes live only in this component's state. */
const ActivationCodes = ({ electionId, onChanged }: { electionId: number; onChanged: () => void }): JSX.Element => {
  const { showPopup } = usePopup()
  const [filter, setFilter] = useState<CodeFilter>({})
  const [cohort, setCohort] = useState('')
  const [faculties, setFaculties] = useState<{ code: string; name: string }[]>([])
  const [batch, setBatch] = useState<ActivationBatch | null>(null)
  const [printing, setPrinting] = useState(false)
  const [batches, setBatches] = useState<BatchSummary[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const loadBatches = useCallback(async () => {
    try {
      setBatches(await listActivationBatches(electionId))
    } catch (e) {
      setError(messageOf(e, 'Daftar batch gagal dimuat.'))
    }
  }, [electionId])

  useEffect(() => {
    void loadBatches()
  }, [loadBatches])

  useEffect(() => {
    // Only a choice for the filter: without the list, the other fields still work.
    fetchFaculties().then((r) => setFaculties(r.data ?? []), () => setFaculties([]))
  }, [])

  const holdsCodes = batch !== null
  useUnsaved(holdsCodes ? 'Kode aktivasi di halaman ini tidak dapat ditampilkan lagi setelah Anda keluar. Sudah dicetak atau diunduh?' : null)

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await action()
    } finally {
      setBusy(false)
    }
  }

  /** Only what is really set: the server refuses a blank value rather than reading it as everyone. */
  const applied = (): CodeFilter => ({ ...filter, search: filter.search?.trim() || undefined, ...(cohort ? { cohort_year: Number(cohort) } : {}) })
  const scope = () => (Object.values(applied()).some(Boolean) ? 'yang cocok dengan filter' : 'di seluruh DPT pemilu ini')
  const cohortInvalid = cohort !== '' && !/^\d{4}$/.test(cohort)

  const issue = () =>
    run(async () => {
      const chosen = applied()
      try {
        const waiting = await countWithoutCode(electionId, chosen)
        const go = await showPopup({
          title: 'Terbitkan Kode Aktivasi',
          message: `${waiting} pemilih ${scope()} belum aktif dan belum memegang kode. Terbitkan kode untuk mereka?\n\nKode hanya ditampilkan sekali: cetak kartu atau unduh CSV sebelum meninggalkan halaman ini.`,
          type: 'warning',
          confirmText: 'Terbitkan',
          cancelText: 'Batal',
        })
        if (!go) return
      } catch (e) {
        setError(messageOf(e, 'Jumlah pemilih gagal dimuat.'))
        return
      }
      try {
        const issued = await issueActivationCodes(electionId, chosen)
        setBatch(issued.codes.length > 0 ? issued : null)
        const s = issued.skipped
        setNotice(
          `${issued.issued} kode diterbitkan. Dilewati: ${s.live_code} masih memegang kode${issued.skipped_other_elections > 0 ? ` (${issued.skipped_other_elections} di antaranya dari pemilu lain)` : ''}, ${s.activated} sudah aktif, ${s.inactive} diblokir atau nonaktif, ${s.no_account} tanpa akun.`,
        )
      } catch (e) {
        const refused = isApiError(e) && e.status < 500
        setError(
          refused
            ? e.message
            : `${messageOf(e, 'Jawaban server tidak diterima.')} Periksa daftar batch di bawah: jika ada batch baru yang kodenya tidak Anda terima, cabut batch itu lalu terbitkan lagi.`,
        )
      }
      await loadBatches()
      onChanged()
    })

  const revoke = (target: RevokeTarget, what: string) =>
    run(async () => {
      try {
        const { count, other_elections: others } = await countLiveCodes(electionId, target)
        if (count === 0) {
          setNotice(`Tidak ada kode yang masih berlaku ${what}.`)
          return
        }
        const go = await showPopup({
          title: 'Cabut Kode Aktivasi',
          message: `${count} kode yang masih berlaku ${what} akan dicabut dan tidak dapat dipakai lagi.${others > 0 ? `\n\n${others} di antaranya diterbitkan untuk pemilu lain. Akun pemilih berlaku untuk semua pemilu, jadi kode itu ikut dicabut.` : ''}\n\nLanjutkan?`,
          type: 'warning',
          confirmText: `Cabut ${count} Kode`,
          cancelText: 'Batal',
        })
        if (!go) return
        setNotice(`${await revokeActivationCodes(electionId, target, count)} kode dicabut.`)
        if ('batch_id' in target && target.batch_id === batch?.batch_id) setBatch(null)
        onChanged()
      } catch (e) {
        setError(messageOf(e, 'Kode gagal dicabut.'))
      }
      await loadBatches()
    })

  const downloadCsv = () => {
    if (!batch) return
    const url = URL.createObjectURL(new Blob([activationCsv(batch, window.location.origin)], { type: 'text/csv;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `kode-aktivasi-${batch.batch_id}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  const discard = async () => {
    const go = await showPopup({
      title: 'Tutup Batch',
      message: 'Kode pada batch ini tidak dapat ditampilkan lagi. Sudah dicetak atau diunduh?',
      type: 'warning',
      confirmText: 'Ya, Tutup',
      cancelText: 'Batal',
    })
    if (go) setBatch(null)
  }

  const set = (key: keyof CodeFilter, value: string) => setFilter((f) => ({ ...f, [key]: value || undefined }))

  return (
    <section className="card" aria-labelledby="activation-codes-title">
      <h2 id="activation-codes-title">Kode Aktivasi</h2>
      <p>
        Setiap pemilih yang belum aktif dan belum memegang kode mendapat satu kode, berlaku 7 hari. Kode yang sudah dibagikan tidak diganti. Siapa pun
        yang memegang kartu atau CSV dapat memilih atas nama pemilihnya: bagikan langsung kepada yang bersangkutan.
      </p>
      <div className="filters">
        <input type="search" aria-label="Cari nama atau NIM untuk kode aktivasi" placeholder="Nama atau NIM (semua)" value={filter.search ?? ''} onChange={(e) => set('search', e.target.value)} />
        <select aria-label="Tipe pemilih untuk kode aktivasi" value={filter.voter_type ?? ''} onChange={(e) => set('voter_type', e.target.value)}>
          <option value="">Semua Tipe</option>
          <option value="STUDENT">Mahasiswa</option>
          <option value="LECTURER">Dosen</option>
          <option value="STAFF">Staf</option>
        </select>
        <select aria-label="Fakultas untuk kode aktivasi" value={filter.faculty_code ?? ''} onChange={(e) => set('faculty_code', e.target.value)}>
          <option value="">Semua Fakultas</option>
          {faculties.map((f) => (
            <option key={f.code} value={f.code}>
              {f.name}
            </option>
          ))}
        </select>
        <input inputMode="numeric" aria-label="Angkatan untuk kode aktivasi" aria-invalid={cohortInvalid} placeholder="Angkatan (semua)" value={cohort} onChange={(e) => setCohort(e.target.value.trim())} />
      </div>
      <div className="form-actions">
        <button className="btn-outline" type="button" disabled={busy || cohortInvalid} onClick={() => void revoke({ filter: applied() }, scope())}>
          Cabut Kode Sesuai Filter
        </button>
        <button className="btn-primary" type="button" disabled={busy || cohortInvalid || holdsCodes} onClick={() => void issue()}>
          {busy ? 'Memproses...' : 'Terbitkan Kode'}
        </button>
      </div>
      {error && <p role="alert" className="error-text">{error}</p>}
      {notice && <p role="status">{notice}</p>}

      {batch && (
        <div className="card warning">
          <p>
            <strong>{batch.codes.length} kode</strong> pada batch <code>{batch.batch_id}</code>. Hanya ada di halaman ini; tutup batch sebelum menerbitkan yang lain.
          </p>
          <p>Saat membuka CSV, impor kolom NIM/NIDN/NIP sebagai teks agar angka nol di depan tidak hilang.</p>
          <div className="form-actions">
            <button className="btn-primary" type="button" onClick={() => setPrinting(true)}>
              Cetak Kartu
            </button>
            <button className="btn-outline" type="button" onClick={downloadCsv}>
              Unduh CSV
            </button>
            <button className="btn-outline" type="button" onClick={() => void discard()}>
              Tutup Batch
            </button>
          </div>
        </div>
      )}
      {batch && printing && <ActivationCards batch={batch} onClose={() => setPrinting(false)} />}

      <h3>Batch yang Diterbitkan</h3>
      {batches === null && !error && <p>Memuat daftar batch...</p>}
      {batches?.length === 0 && <p>Belum ada.</p>}
      {batches && batches.length > 0 && (
        <div className="table-wrapper">
          <table>
            <thead>
              <tr>
                <th>Batch</th>
                <th>Waktu</th>
                <th>Admin</th>
                <th>Jumlah</th>
                <th>Dipakai</th>
                <th>Masih Berlaku</th>
                <th>Aksi</th>
              </tr>
            </thead>
            <tbody>
              {batches.map((b) => (
                <tr key={b.batch_id}>
                  <td>
                    <code>{b.batch_id}</code>
                  </td>
                  <td>{new Date(b.issued_at).toLocaleString('id-ID')}</td>
                  <td>{b.issued_by ?? '-'}</td>
                  <td>{b.count}</td>
                  <td>{b.used}</td>
                  <td>{b.live}</td>
                  <td>
                    <button className="btn-table" type="button" aria-label={`Cabut batch ${b.batch_id}`} disabled={busy || b.live === 0} onClick={() => void revoke({ batch_id: b.batch_id }, 'pada batch ini')}>
                      Cabut
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

export default ActivationCodes
