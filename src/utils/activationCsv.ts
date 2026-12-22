import type { ActivationBatch } from '../services/adminActivationCodes'
import { formatCode, setPasswordLink } from './accountCode'

/** A quoted CSV cell. One that a spreadsheet would run as a formula gets an apostrophe in front. */
export const csvCell = (text: string): string => `"${(/^[=+\-@\t\r\n]/.test(text) ? `'${text}` : text).replace(/"/g, '""')}"`

/** The batch as CSV: byte-order mark (else Excel misreads non-ASCII names) and semicolons, as the import template. */
export const activationCsv = (batch: ActivationBatch, origin: string): string => {
  const expires = batch.expires_at ? new Date(batch.expires_at).toLocaleString('id-ID') : ''
  const rows = [
    ['Nama', 'NIM/NIDN/NIP', 'Kode Aktivasi', 'Tautan', 'Berlaku Sampai'],
    ...batch.codes.map((c) => [c.name, c.identifier, formatCode(c.code), setPasswordLink(origin, c.identifier, c.code), expires]),
  ]
  return `\ufeff${rows.map((r) => r.map(csvCell).join(';')).join('\r\n')}\r\n`
}
