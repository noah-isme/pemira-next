import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import VoterCodeCard from '../../components/admin/VoterCodeCard'
import { ToastProvider } from '../../components/Toast'
import ResetPassword from '../ResetPassword'

vi.mock('next/navigation', async () => (await import('../../router/__tests__/navigationMock')).nextNavigationMock())

let calls: { url: string; method?: string; body: unknown }[]
let answer: () => Response
beforeEach(() => {
  calls = []
  answer = () => Response.json({ data: { success: true, message: 'ok' } })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(String(init.body)) : undefined })
    return answer()
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

const field = (name: string) => document.querySelector<HTMLInputElement>(`input[name="${name}"]`)!
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } })
const submit = () => act(async () => fireEvent.submit(document.querySelector('form')!))

it('the link fills in identifier and code, and the code leaves the address bar', async () => {
  window.history.replaceState(null, '', '/reset-password#id=2000000005&code=ABCDEFGH2345')
  render(<ResetPassword />)
  expect(field('identifier').value).toBe('2000000005')
  expect(field('code').value).toBe('ABCD-EFGH-2345')
  expect(window.location.href).toMatch(/\/reset-password$/)
  type('newPassword', 'password-baru')
  type('confirmPassword', 'password-baru')
  await submit()
  expect(calls).toEqual([
    { url: '/api/v1/auth/set-password', method: 'POST', body: { identifier: '2000000005', code: 'ABCDEFGH2345', new_password: 'password-baru' } },
  ])
  expect(screen.getByRole('status')).toHaveTextContent('Password berhasil disimpan')
  expect(field('code').value).toBe('')
})

it('typed input works; a malformed code or a short password is refused before a request', async () => {
  render(<ResetPassword />)
  // Submitted before the script runs, the form must not put its fields in the URL.
  expect(document.querySelector('form')).toHaveAttribute('method', 'post')
  type('identifier', '2000000005')
  type('code', 'ABCD-EFGH')
  type('newPassword', 'password-baru')
  type('confirmPassword', 'password-baru')
  await submit()
  expect(screen.getByRole('alert')).toHaveTextContent('12 huruf dan angka')
  type('code', 'abcd efgh 2345')
  type('newPassword', 'pendek1')
  type('confirmPassword', 'pendek1')
  await submit()
  expect(screen.getByRole('alert')).toHaveTextContent('minimal 8')
  expect(calls).toEqual([])
  type('newPassword', 'password-baru')
  type('confirmPassword', 'password-baru')
  answer = () => Response.json({ code: 'INVALID_CODE', message: 'Kode salah' }, { status: 400 })
  await submit()
  expect(calls).toHaveLength(1)
  expect(screen.getByRole('alert')).toHaveTextContent('Kode salah')
})

it('the admin card shows a code once, with a link that carries it in the fragment', async () => {
  answer = () =>
    Response.json(
      { data: { voter_id: 5, identifier: '2000000005', name: 'Contoh', purpose: 'RESET', code: 'ABCDEFGH2345', expires_at: '2026-12-22T03:15:00Z' } },
      { status: 201 },
    )
  render(<ToastProvider><VoterCodeCard voterId={5} /></ToastProvider>)
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Terbitkan Kode' })))
  expect(calls).toMatchObject([{ url: '/api/v1/admin/voters/5/reset-code', method: 'POST' }])
  expect(screen.getByTestId('account-code')).toHaveTextContent('ABCD-EFGH-2345')
  expect(screen.getByTestId('account-code-link')).toHaveTextContent('/reset-password#id=2000000005&code=ABCDEFGH2345')
  fireEvent.click(screen.getByRole('button', { name: 'Tutup' }))
  expect(screen.queryByTestId('account-code')).toBeNull()
})

it('the admin card shows why no code was issued', async () => {
  answer = () => Response.json({ code: 'ACCOUNT_MISSING', message: 'Pemilih ini belum memiliki akun.' }, { status: 409 })
  render(<ToastProvider><VoterCodeCard voterId={5} /></ToastProvider>)
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Terbitkan Kode' })))
  expect(screen.getByRole('alert')).toHaveTextContent('belum memiliki akun')
})
