/** The help, FAQ and flow pages describe the flows that exist (docs/tps-flow.md), and no page still describes the old ones. */
import fs from 'node:fs'
import path from 'node:path'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, describe, expect, it, test, vi } from 'vitest'
import FAQSection from '../../components/FAQSection'
import FlowGuide from '../../components/FlowGuide'
import AdminFlowGuide from '../AdminFlowGuide'
import VoterHelp from '../VoterHelp'

vi.mock('next/navigation', async () => (await import('../../router/__tests__/navigationMock')).nextNavigationMock())
vi.mock('../../components/admin/AdminLayout', () => ({ default: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))
vi.mock('../../hooks/useVotingSession', () => ({ useVotingSession: () => ({ session: null }) }))
vi.mock('../../hooks/useDashboardPemilih', () => ({ useDashboardPemilih: () => ({ user: null }) }))

afterEach(cleanup)

/** Text of a page with every question opened in turn (some pages show one answer at a time). */
const textOf = (page: ReactElement, tabs: string[] = []) => {
  render(page)
  let text = document.body.textContent!
  for (const tab of tabs) {
    fireEvent.click(screen.getByRole('button', { name: tab }))
    text += document.body.textContent
  }
  for (const question of document.querySelectorAll('.faq-question')) {
    fireEvent.click(question)
    text += document.body.textContent
  }
  return text
}

const rules: [string, RegExp][] = [
  ['accounts come from the roll and a code that lives 7 days', /daftar pemilih.*7 hari/],
  ['TPS: check-in lifetimes, and close ends what is unfinished', /10 menit.*15 menit.*(hangus.*ditutup|ditutup.*hangus)/],
  ['the receipt does not name the choice', /bukan pilihan/],
  ['results after close and seal', /ditutup.*disegel/],
]

describe.each<[string, () => string]>([
  ['/panduan', () => textOf(<FlowGuide />)],
  ['landing FAQ', () => textOf(<FAQSection />)],
  ['/dashboard/bantuan', () => textOf(<VoterHelp />, ['Voting di TPS'])],
])('%s', (_page, text) => {
  it.each(rules)('%s', (_rule, says) => {
    expect(text()).toMatch(says)
  })
})

test('the TPS steps are a check-in, an approval and a vote on the own phone', () => {
  for (const [page, tabs] of [[<FlowGuide key="a" />, []], [<VoterHelp key="b" />, ['Voting di TPS']]] as [ReactElement, string[]][]) {
    expect(textOf(page, tabs)).toMatch(/Check-in.*Tunggu Persetujuan.*Pilih di Ponsel Anda/)
    cleanup()
  }
})

test('the admin guide follows import, activation, approval, closing and sealing', () => {
  const text = textOf(<AdminFlowGuide />)
  expect(text).toMatch(/Impor Daftar Pemilih.*Aktivasi Akun.*Tutup & Segel.*Publikasi Hasil/)
  expect(text).toMatch(/berlaku 7 hari/)
  expect(text).toMatch(/Persetujuan Petugas.*10 menit.*15 menit.*hangus/)
})

const OLD_FLOWS = [
  /QR (surat suara|paslon|kandidat|pendaftaran)/i,
  /(scan|pindai|memindai) QR (di|pada) surat suara/i,
  /coblos|bilik suara|kotak (suara|pemilihan)|tinta jari/i,
  /(ambil|masukkan) surat suara/i,
  /(halaman|form) registrasi|registrasi akun|daftar atau login|\bbuat akun/i,
  /saat pendaftaran/i,
  /akun kampus|email kampus/i,
  /token bukti/i,
  /\$\{[^}]*\}@/,
]

test('no page still describes self-registration, printed ballots or an invented receipt', () => {
  const root = path.resolve(__dirname, '../..')
  const files = fs
    .readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !/__tests__|\.test\.|^(test|server)\//.test(file))
  expect(files.length).toBeGreaterThan(100)
  const found = files.flatMap((file) => {
    const text = fs.readFileSync(path.join(root, file), 'utf8')
    return OLD_FLOWS.flatMap((old) => (old.test(text) ? [`${file}: ${old}`] : []))
  })
  expect(found).toEqual([])
})
