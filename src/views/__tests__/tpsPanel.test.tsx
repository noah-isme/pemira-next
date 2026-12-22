// The rules of docs/tps-flow.md section 11 for the operator panel, under their names there.
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import type { ComponentType } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import nextConfig from '../../../next.config'
import { PANEL_POLL } from '../../config/polling'
import { PanelAssignmentsProvider } from '../../hooks/usePanelAssignments'
import { navigationState, resetRouter, router } from '../../router/__tests__/navigationMock'
import { __resetSession } from '../../state/session'
import { importGraph } from '../../test/importGraph'
import { ordersPerHour, STATION_HOUR } from '../../test/pollCost'
import { FakeReader, click, installCamera, noAnswer, open, pass, refusal, setHidden } from '../../test/tpsPhone'
import { StationServer } from '../../test/tpsStation'
import { openCameraPage } from '../../utils/cameraPage'
import AdminTPSPanel from '../AdminTPSPanel'
import TPSCheckInSuccess from '../TPSCheckInSuccess'
import TPSPanelDashboard from '../TPSPanelDashboard'
import TPSPanelHistory from '../TPSPanelHistory'
import TPSPanelSettings from '../TPSPanelSettings'
import TPSQRScanner from '../TPSQRScanner'
import TPSVoterDetail from '../TPSVoterDetail'

vi.mock('next/navigation', async () => (await import('../../router/__tests__/navigationMock')).nextNavigationMock())
vi.mock('@zxing/library', async () => ({ BrowserQRCodeReader: (await import('../../test/tpsPhone')).FakeReader }))
vi.mock('../../utils/cameraPage', () => ({ openCameraPage: vi.fn(), cameraBlockedByPage: () => false }))
vi.mock('../../hooks/useActiveElection', () => ({ useActiveElection: () => ({ activeElectionId: 3 }) }))
const signOut = vi.hoisted(() => vi.fn())
vi.mock('../../hooks/useSignOut', () => ({ useSignOut: () => signOut }))

let server: StationServer

beforeEach(() => {
  vi.useFakeTimers()
  resetRouter()
  vi.mocked(openCameraPage).mockReset()
  installCamera()
  __resetSession({ status: 'authenticated', user: { id: 9, username: 'op', role: 'TPS_OPERATOR', profile: { name: 'Citra' } } })
  server = new StationServer()
  vi.stubGlobal('fetch', server.fetch)
  vi.spyOn(Math, 'random').mockReturnValue(0.5) // no jitter
  Object.defineProperty(document, 'hidden', { configurable: true, value: false })
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const show = async (View: ComponentType, at: string, params: Record<string, string> = {}) => {
  const url = new URL(at, 'http://x')
  Object.assign(navigationState, { pathname: url.pathname, search: url.search, params })
  return open(
    <PanelAssignmentsProvider>
      <View />
    </PanelAssignmentsProvider>,
  )
}
const dashboard = () => show(TPSPanelDashboard, '/tps-panel?tpsId=7')
const queue = () => within(screen.getByTestId('queue'))
const wentTo = () => [...router.replace.mock.calls, ...router.push.mock.calls].map((c) => c[0])
const gaps = (calls: { at: number }[]) => calls.slice(1).map((c, i) => c.at - calls[i].at)
const enterNim = async (nim: string) => {
  fireEvent.change(screen.getByLabelText('NIM pemilih (tanpa QR)'), { target: { value: nim } })
  await click('Check-in')
}
const OPEN = 'GET /checkins?status=OPEN'

describe('actions', () => {
  test('approve, reject and cancel show the state of the server at once', async () => {
    server.add(1)
    server.add(2)
    await dashboard()
    await click('Setujui Pemilih 1')
    expect(server.at('POST /checkins/1/approve')).toHaveLength(1)
    expect(queue().getByRole('button', { name: 'Batalkan Pemilih 1' })).toBeTruthy()

    await click('Tolak Pemilih 2')
    fireEvent.change(screen.getByPlaceholderText('Alasan penolakan'), { target: { value: '  Kartu tidak sesuai ' } })
    await click('Tolak check-in')
    expect(server.at('POST /checkins/2/reject').map((c) => c.body)).toEqual([{ reason: 'Kartu tidak sesuai' }])
    expect(queue().queryByText('Pemilih 2')).toBeNull()

    await click('Batalkan Pemilih 1')
    await click('Batalkan check-in')
    expect(server.at('POST /checkins/1/cancel')).toHaveLength(1)
    expect(queue().getByText('Tidak ada pemilih yang menunggu.')).toBeTruthy()
  })

  test('a rejection needs a reason of at most 140 characters', async () => {
    server.add(1)
    await dashboard()
    for (const reason of ['  ', 'x'.repeat(141)]) {
      await click('Tolak Pemilih 1')
      fireEvent.change(screen.getByPlaceholderText('Alasan penolakan'), { target: { value: reason } })
      await click('Tolak check-in')
      expect(screen.getByText(/Alasan penolakan harus diisi/)).toBeTruthy()
    }
    expect(server.at('POST /checkins/1/reject')).toHaveLength(0)
  })

  test('tps.rule.panel.second-operator-409-ui', async () => {
    const row = server.add(1)
    await dashboard()
    server.handlers['POST /checkins/1/approve'] = () => {
      Object.assign(row, { status: 'USED', approved_by_name: 'Budi' })
      return refusal(409, 'CHECKIN_NOT_PENDING', { current_status: 'USED', acted_by_me: false })
    }
    await click('Setujui Pemilih 1')
    expect(queue().getByText('Sudah diproses oleh Budi.')).toBeTruthy()
    expect(document.querySelector('[class*="toast"]')?.textContent ?? '').toBe('')
    await pass(PANEL_POLL.busyMs)
    expect(queue().queryByText('Pemilih 1')).toBeNull()
  })

  test('tps.rule.panel.lost-approve-response-reconciles', async () => {
    const row = server.add(1)
    await dashboard()
    server.handlers['POST /checkins/1/approve'] = () => {
      row.status = 'APPROVED' // done, but the answer is lost
      return noAnswer()
    }
    await click('Setujui Pemilih 1')
    expect(queue().getByText('Boleh memilih')).toBeTruthy()
    expect(queue().queryByText(/belum menjawab/)).toBeNull()

    // Nothing was done: the row says so and can be tried again; the refusal of a repeat by the same operator is success.
    server.add(2)
    await pass(PANEL_POLL.busyMs)
    server.handlers['POST /checkins/2/approve'] = noAnswer
    await click('Setujui Pemilih 2')
    expect(queue().getByText(/Server belum menjawab/)).toBeTruthy()
    server.handlers['POST /checkins/2/approve'] = () => {
      server.rows[0].status = 'APPROVED'
      return refusal(409, 'CHECKIN_NOT_PENDING', { current_status: 'APPROVED', acted_by_me: true })
    }
    await click('Setujui Pemilih 2')
    expect(queue().getAllByText('Boleh memilih')).toHaveLength(2)
    expect(queue().queryByText(/Sudah diproses/)).toBeNull()
  })
})

describe('polling', () => {
  test('tps.rule.panel.poll-cadence', async () => {
    server.add(1)
    await dashboard()
    await pass(150_000)
    expect(new Set(gaps(server.polls()))).toEqual(new Set([5000]))

    const before = server.polls().length
    await click('Setujui Pemilih 1')
    expect(server.polls()).toHaveLength(before + 1) // after an action, at once

    server.rows[0].status = 'USED'
    await pass(PANEL_POLL.activityWindowMs + 10_000)
    server.calls = []
    await pass(60_000)
    expect(new Set(gaps(server.polls()))).toEqual(new Set([15_000]))

    await setHidden(true)
    server.calls = []
    await pass(100_000)
    expect(new Set(gaps(server.polls()))).toEqual(new Set([30_000]))
    server.calls = []
    await setHidden(false)
    expect(server.polls()).toHaveLength(1)

    server.calls = []
    await pass(600_000)
    expect(server.at('GET /dashboard')).toHaveLength(2) // every five minutes
    expect(server.at('GET /stats/timeline')).toHaveLength(2)
  })

  test('tps.rule.panel.poll-backoff', async () => {
    server.add(1)
    await dashboard()
    server.handlers[OPEN] = () => refusal(503, 'SERVICE_UNAVAILABLE')
    server.calls = []
    await pass(200_000)
    expect(gaps(server.polls()).slice(0, 5)).toEqual([10_000, 20_000, 40_000, 60_000, 60_000])
  })

  test('tps.rule.panel.poll-cost-budget', () => {
    expect(ordersPerHour({ operators: 1 }).panel).toBeLessThan(900)
    expect(ordersPerHour({ operators: 2 }).total).toBeLessThanOrEqual(STATION_HOUR.budget)
  })

  test('tps.rule.panel.offline-banner', async () => {
    server.add(1)
    await dashboard()
    server.handlers[OPEN] = noAnswer
    await pass(16_000)
    expect(screen.queryByRole('alert')).toBeNull() // two failures
    await pass(20_000)
    expect(screen.getByRole('alert').textContent).toMatch(/Koneksi terputus.*Data terakhir: 10[.:]00[.:]00/)
    expect(queue().getByText('tidak terbaru')).toBeTruthy()
    expect(screen.getByTestId('queue').className).toContain('stale')
    expect(queue().getByText('Pemilih 1')).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Setujui Pemilih 1' }).disabled).toBe(false)
    server.handlers = {}
    await pass(60_000)
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('checking a voter in', () => {
  const desk = () => show(TPSQRScanner, '/tps-panel/scan-qr?tpsId=7')

  test('by QR and by NIM, then the screen that names the voter', async () => {
    await desk()
    await click('Mulai kamera')
    FakeReader.last.emit('PEMIRA|V1|x')
    await pass(0)
    expect(server.at('POST /checkin/scan').map((c) => c.body)).toEqual([{ qr_payload: 'PEMIRA|V1|x' }])
    expect(wentTo()).toEqual(['/tps-panel/checkin-success?tpsId=7&checkin=900'])
    expect(FakeReader.last.resets).toBeGreaterThan(0)

    cleanup()
    resetRouter()
    server.add(5)
    await desk()
    await enterNim(' 205 ')
    expect(server.at('POST /checkin/manual').map((c) => c.body)).toEqual([{ nim: '205' }])
    expect(wentTo()).toEqual(['/tps-panel/checkin-success?tpsId=7&checkin=5&existing=1'])

    cleanup()
    resetRouter()
    await show(TPSCheckInSuccess, '/tps-panel/checkin-success?tpsId=7&checkin=900')
    for (const text of ['Pemilih berhasil check-in', 'Pemilih 900', '20900', 'Informatika, Teknik', 'Boleh memilih']) expect(screen.getByText(text)).toBeTruthy()
    await pass(4000)
    expect(wentTo()).toEqual(['/tps-panel?tpsId=7'])
  })

  test('tps.rule.panel.scanner-cooldown-dedupe', async () => {
    await show(AdminTPSPanel, '/admin/tps/panel?tpsId=7')
    await click('Mulai kamera')
    const posts = () => server.at('POST /checkin/scan').length
    for (let i = 0; i < 40; i++) {
      FakeReader.last.emit('A') // held in front of the camera for ten seconds
      await pass(250)
    }
    expect(posts()).toBe(1)
    FakeReader.last.emit('B')
    await pass(0)
    expect(posts()).toBe(2)
    await pass(500)
    FakeReader.last.emit('C') // any other code within 1.5 s
    await pass(0)
    expect(posts()).toBe(2)
    await pass(6000)
    FakeReader.last.emit('B') // shown again later
    await pass(0)
    expect(posts()).toBe(3)
  })

  test('tps.rule.panel.manual-voted-message', async () => {
    await desk()
    for (const route of ['POST /checkin/manual', 'POST /checkin/scan']) server.handlers[route] = () => refusal(409, 'ALREADY_VOTED')
    await enterNim('201')
    expect(screen.getByRole('alert').textContent).toBe('Pemilih sudah memberikan suara.')
    await click('Mulai kamera')
    FakeReader.last.emit('PEMIRA|V1|x')
    await pass(0)
    expect(screen.getByRole('alert').textContent).toBe('Pemilih sudah memberikan suara.')
    expect(wentTo()).toEqual([])
  })

  test('tps.rule.panel.camera-denied-fallback-manual', async () => {
    const camera = installCamera()
    camera.getUserMedia.mockRejectedValue(Object.assign(new Error('no'), { name: 'NotAllowedError' }))
    await desk()
    expect(screen.getByLabelText('NIM pemilih (tanpa QR)')).toBeTruthy() // before any error too
    await click('Mulai kamera')
    expect(screen.getByRole('alert').textContent).toMatch(/Izin kamera ditolak.*NIM/)
    await enterNim('201')
    expect(server.at('POST /checkin/manual')).toHaveLength(1)
  })

  test('tps.rule.panel.insecure-context-message', async () => {
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined })
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false })
    await desk()
    await click('Mulai kamera')
    expect(screen.getByRole('alert').textContent).toContain('Kamera memerlukan koneksi HTTPS')
    expect(screen.getByLabelText('NIM pemilih (tanpa QR)')).toBeTruthy()
  })
})

test('tps.rule.panel.tpsid-carried', async () => {
  server.add(1)
  await dashboard()
  for (const [button, target] of [['Pindai QR pemilih', '/tps-panel/scan-qr?tpsId=7'], ['Input NIM', '/tps-panel/scan-qr?tpsId=7&manual=1']]) {
    await click(button)
    expect(openCameraPage).toHaveBeenLastCalledWith(target)
  }
  for (const name of ['Riwayat', 'Informasi TPS', 'Pemilih 1']) await click(name)
  expect(wentTo()).toEqual(['/tps-panel/riwayat?tpsId=7', '/tps-panel/settings?tpsId=7', '/tps-panel/detail/1?tpsId=7'])

  const others: [ComponentType, string, Record<string, string>?][] = [
    [TPSQRScanner, '/tps-panel/scan-qr?tpsId=7'],
    [TPSCheckInSuccess, '/tps-panel/checkin-success?tpsId=7&checkin=1'],
    [TPSVoterDetail, '/tps-panel/detail/1?tpsId=7', { id: '1' }],
    [TPSPanelHistory, '/tps-panel/riwayat?tpsId=7'],
    [TPSPanelSettings, '/tps-panel/settings?tpsId=7'],
  ]
  for (const [View, at, params] of others) {
    cleanup()
    resetRouter()
    await show(View, at, params)
    await click('← Kembali ke dashboard TPS')
    expect(wentTo()).toEqual(['/tps-panel?tpsId=7'])
  }
  // And nowhere in the source is there another way to build such an address.
  for (const file of panelFiles) expect(read(file), file).not.toMatch(/(navigate|openCameraPage)\(\s*['"`]\/tps-panel/)
})

test('without a station: the only one opens, several are offered, none is said', async () => {
  await show(TPSPanelHistory, '/tps-panel/riwayat')
  expect(wentTo()).toEqual(['/tps-panel/riwayat?tpsId=7'])

  cleanup()
  resetRouter()
  server.assignments.push({ election_id: 3, tps: { id: 8, code: 'TPS-08', name: 'Balai', status: 'ACTIVE' } })
  await show(TPSPanelDashboard, '/tps-panel')
  await click('Balai (TPS-08)')
  expect(wentTo()).toEqual(['/tps-panel?tpsId=8'])

  cleanup()
  server.assignments = []
  await show(TPSPanelDashboard, '/tps-panel')
  expect(screen.getByText('Anda belum ditugaskan ke TPS')).toBeTruthy()
  cleanup()
  server.assignments = [{ election_id: 3, tps: { id: 8, code: 'TPS-08', name: 'Balai', status: 'ACTIVE' } }]
  await dashboard()
  expect(screen.getByText('Anda tidak ditugaskan di TPS ini')).toBeTruthy()
  expect(server.polls()).toHaveLength(0)
})

test('tps.rule.panel.history-real', async () => {
  for (let id = 1; id <= 60; id++) server.add(id, id % 2 ? 'USED' : 'REJECTED')
  await show(TPSPanelHistory, '/tps-panel/riwayat?tpsId=7')
  const names = () => screen.getAllByRole('button', { name: /^Pemilih/ }).map((b) => b.textContent)
  expect(names()).toHaveLength(50)
  expect(names()[0]).toBe('Pemilih 60')
  await click('Muat lagi')
  expect(names()).toHaveLength(60)
  expect(server.calls.at(-1)!.path).toBe('GET /checkins?status=ALL&limit=50&before=11')
  expect(screen.queryByRole('button', { name: 'Muat lagi' })).toBeNull()

  fireEvent.change(screen.getByLabelText('Cari nama atau NIM'), { target: { value: '2042' } })
  expect(names()).toEqual(['Pemilih 42'])
  fireEvent.change(screen.getByLabelText('Cari nama atau NIM'), { target: { value: '' } })
  fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'REJECTED' } })
  await pass(0)
  expect(names()).toHaveLength(30)
  expect(server.calls.at(-1)!.path).toBe('GET /checkins?status=REJECTED&limit=50')
})

test('detail and settings are the server\'s', async () => {
  server.add(4, 'APPROVED')
  await show(TPSVoterDetail, '/tps-panel/detail/4?tpsId=7', { id: '4' })
  expect(screen.getByRole('heading', { name: 'Pemilih 4' })).toBeTruthy()
  expect(screen.getByText(/oleh Budi/)).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Batalkan Pemilih 4' })).toBeTruthy()
  cleanup()
  await show(TPSVoterDetail, '/tps-panel/detail/99?tpsId=7', { id: '99' })
  expect(screen.getByText('Check-in tidak ditemukan.')).toBeTruthy()
  cleanup()
  await show(TPSPanelSettings, '/tps-panel/settings?tpsId=7')
  for (const text of ['Gedung A', '08:00 sampai 16:00', 'Citra']) expect(screen.getAllByText(text).length).toBeGreaterThan(0)
  expect(screen.queryByText(/Tutup TPS|Download/)).toBeNull()
  await click('Keluar')
  expect(signOut).toHaveBeenCalledWith('/admin/login')
})

const root = path.resolve(__dirname, '../../..')
const read = (file: string) => readFileSync(path.join(root, file), 'utf8')
const files = (dir: string): string[] =>
  readdirSync(path.join(root, dir)).flatMap((e) => (statSync(path.join(root, dir, e)).isDirectory() ? files(`${dir}/${e}`) : [`${dir}/${e}`]))
const panelFiles = [
  ...files('src/components/tps-panel'),
  ...['TPSPanelDashboard', 'TPSQRScanner', 'TPSCheckInSuccess', 'TPSVoterDetail', 'TPSPanelHistory', 'TPSPanelSettings', 'AdminTPSPanel'].map((v) => `src/views/${v}.tsx`),
  ...['useTPSPanelStore.tsx', 'usePanelAssignments.tsx', 'useCheckinActions.ts', 'useCheckin.ts'].map((h) => `src/hooks/${h}`),
  'src/services/tpsPanel.ts',
  'src/components/TPSPanelHeader.tsx',
]

test('tps.rule.panel.no-local-invented-ids', () => {
  for (const file of panelFiles) expect(read(file), file).not.toMatch(/Math\.random|randomUUID|Date\.now|new Date\(\)|generateId|createToken|token|@ts-nocheck/i)
})

test('tps.rule.panel.no-candidate-in-bundle', () => {
  const entries = [...files('src/app/(tps-panel)').filter((f) => f.endsWith('.tsx')), 'src/app/(admin)/admin/tps/panel/page.tsx', 'src/app/(admin)/layout.tsx', 'src/app/layout.tsx']
  expect(entries.length).toBeGreaterThan(8)
  for (const entry of entries) {
    const graph = importGraph(path.join(root, entry))
    expect(graph.filter((p) => /candidate|kandidat|paslon|mock/i.test(p)), entry).toEqual([])
  }
  // The walk does see such modules where they are.
  expect(importGraph(path.join(root, 'src/app/(admin)/admin/kandidat/layout.tsx')).some((p) => /Candidate/.test(p))).toBe(true)
})

test('tps.rule.panel.voting-room-gone', async () => {
  expect(await nextConfig.redirects!()).toContainEqual({ source: '/tps-panel/mode-voting', destination: '/tps-panel', permanent: false })
  for (const gone of ['src/views/TPSPanelVotingRoom.tsx', 'src/data/tpsPanel.ts']) expect(existsSync(path.join(root, gone)), gone).toBe(false)
  for (const file of panelFiles) expect(read(file), file).not.toMatch(/mode-voting|VotingRoom|bilik/i)
})

test('tps.rule.permissions-policy-camera-panel', async () => {
  const rules = await nextConfig.headers!()
  for (const source of ['/tps-panel/scan-qr', '/admin/tps/panel']) {
    expect(rules).toContainEqual({ source, headers: [{ key: 'Permissions-Policy', value: 'camera=(self)' }] })
  }
  // The policy is the document's: every way into a camera page is a full page load.
  const sources = files('src').filter((f) => /\.tsx?$/.test(f) && !f.includes('__tests__'))
  for (const f of sources) expect(read(f), f).not.toMatch(/(navigate|push|replace)\([^)\n]*(admin\/tps\/panel|scan-qr|TPS_PATHS\.scanner|voting-tps\/scanner)/)
})
