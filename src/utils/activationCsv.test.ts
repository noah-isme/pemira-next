import { parse } from 'csv-parse/sync'
import { expect, it } from 'vitest'
import type { ActivationBatch } from '../services/adminActivationCodes'
import { activationCsv, csvCell } from './activationCsv'

const batch = (...names: string[]): ActivationBatch => ({
  batch_id: 'b', expires_at: '2026-12-29T03:00:00.000Z', issued: names.length, skipped: { live_code: 0, activated: 0, inactive: 0, no_account: 0 }, skipped_other_elections: 0,
  codes: names.map((name, i) => ({ voter_id: i, identifier: `000${i}`, name, code: 'ABCDEFGH2345' })),
})

it.each(['=1+1', '+62', '-1', '@SUM(A1)', '\t=1', '\r=1'])('the cell %j is not a formula', (text) => {
  expect(csvCell(text)).toBe(`"'${text}"`)
})

it('names with accents, delimiters, quotes and line breaks survive; the link carries the code in the fragment', () => {
  const names = ['Žoë Ünal', 'Sari, "Dr."; M.T.', 'dua\nbaris', '=HYPERLINK("http://x";"y")']
  const bytes = new TextEncoder().encode(activationCsv(batch(...names), 'https://pemira.example'))
  expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
  const rows = parse(Buffer.from(bytes), { bom: true, delimiter: ';' }) as string[][]
  expect(rows[0]).toEqual(['Nama', 'NIM/NIDN/NIP', 'Kode Aktivasi', 'Tautan', 'Berlaku Sampai'])
  expect(rows.slice(1).map((r) => r[0])).toEqual([...names.slice(0, 3), `'${names[3]}`])
  expect(rows[1].slice(1, 4)).toEqual(['0000', 'ABCD-EFGH-2345', 'https://pemira.example/reset-password#id=0000&code=ABCDEFGH2345'])
})
