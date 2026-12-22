import { START, refusal, type Call, type Handler } from './tpsPhone'
import type { CheckinItem, CheckinState, StationAssignment } from '../types/tpsPanel'

const iso = (ms: number) => new Date(ms).toISOString()

/** A stand-in for the panel's endpoints of station 7 of election 3. */
export class StationServer {
  calls: Call[] = []
  readonly epoch = performance.now()
  assignments: StationAssignment[] = [{ election_id: 3, tps: { id: 7, code: 'TPS-07', name: 'Aula', status: 'ACTIVE' } }]
  rows: CheckinItem[] = []
  handlers: Record<string, Handler> = {}
  now = () => START + (performance.now() - this.epoch)

  add(id: number, status: CheckinState = 'PENDING'): CheckinItem {
    const at = iso(this.now())
    const row: CheckinItem = {
      id,
      status,
      source: 'STATION_QR',
      voter: { id: id + 500, nim: `20${id}`, name: `Pemilih ${id}`, faculty: 'Teknik', study_program: 'Informatika', cohort_year: 2023 },
      created_at: at,
      expires_at: iso(this.now() + 600_000),
      approved_at: status === 'APPROVED' || status === 'USED' ? at : null,
      ended_at: null,
      rejection_reason: null,
      approved_by_name: status === 'APPROVED' || status === 'USED' ? 'Budi' : null,
    }
    this.rows.unshift(row)
    return row
  }

  /** Calls by method and the part of the path after the station. */
  at = (route: string) => this.calls.filter((c) => c.path === route)
  polls = () => this.at('GET /checkins?status=OPEN')

  private summary() {
    const n = (s: CheckinState) => this.rows.filter((r) => r.status === s).length
    return { pending: n('PENDING'), approved: n('APPROVED'), used: n('USED'), rejected: n('REJECTED'), expired: n('EXPIRED'), cancelled: n('CANCELLED') }
  }

  private answer(call: Call): Response {
    const [method, path] = call.path.split(' ')
    const url = new URL(path, 'http://x')
    const data = (value: unknown, status = 200) => Response.json({ data: value }, { status })
    if (path === '/tps-panel/assignments') return data({ items: this.assignments })
    if (path === '/dashboard') {
      return data({
        election: { id: 3, status: 'VOTING_OPEN', voting_start_at: iso(START), voting_end_at: iso(START + 3_600_000) },
        tps: { id: 7, code: 'TPS-07', name: 'Aula', location: 'Gedung A', status: 'ACTIVE', open_time: '08:00:00', close_time: '16:00:00' },
        me: { user_id: 9, name: 'Citra', role: 'TPS_OPERATOR' },
        summary: this.summary(),
        last_activity_at: null,
        server_now: iso(this.now()),
      })
    }
    if (path === '/stats/timeline') return data({ points: [{ hour: iso(START), checked_in: 4, voted: 2 }] })
    if (url.pathname === '/checkins') {
      const status = url.searchParams.get('status')
      const before = Number(url.searchParams.get('before')) || Infinity
      const limit = Number(url.searchParams.get('limit')) || 50
      const found = this.rows.filter((r) => r.id < before && (status === 'ALL' || r.status === status || (status === 'OPEN' && ['PENDING', 'APPROVED'].includes(r.status))))
      const items = found.slice(0, limit)
      return data({ items, summary: this.summary(), server_now: iso(this.now()), next_before: found.length > limit ? items[limit - 1].id : null })
    }
    if (method === 'POST' && path.startsWith('/checkin/')) {
      const open = this.rows.find((r) => ['PENDING', 'APPROVED'].includes(r.status) && `20${r.id}` === call.body?.nim)
      return data({ created: !open, checkin: open ?? this.add(900, 'APPROVED') }, open ? 200 : 201)
    }
    const [, , id, action] = path.split('/')
    const row = this.rows.find((r) => r.id === Number(id))
    if (!row) return refusal(404, 'CHECKIN_NOT_FOUND')
    if (action) Object.assign(row, { status: { approve: 'APPROVED', reject: 'REJECTED', cancel: 'CANCELLED' }[action], rejection_reason: call.body?.reason ?? null })
    return data({ checkin: row })
  }

  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const path = `${init.method ?? 'GET'} ${url.replace('/api/v1', '').replace('/admin/elections/3/tps/7', '')}`
    const call: Call = { at: Math.round(performance.now() - this.epoch), url, path, body: init.body ? JSON.parse(String(init.body)) : undefined, key: null }
    this.calls.push(call)
    // Answers are copies, as over the network.
    return (this.handlers[path] ?? ((c: Call) => this.answer(c)))(call)
  }
}
