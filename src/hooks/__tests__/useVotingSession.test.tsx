/** The name shown to a voter comes from the session only: nobody is given an invented one. */
import { renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { useVotingSession } from '../useVotingSession'

const session = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
vi.mock('../useSession', () => ({ useSession: () => session.value }))

const shown = (user: unknown) => {
  session.value = { status: user ? 'authenticated' : 'anonymous', user, failed: false, hasVoted: false, votingStatus: 'open' }
  return renderHook(() => useVotingSession()).result.current
}

it('a visitor who is not signed in has no profile', () => {
  expect(shown(null)).toMatchObject({ session: null, mahasiswa: undefined })
})

it('an admin is not a voter', () => {
  expect(shown({ id: 1, username: 'admin', role: 'ADMIN' })).toMatchObject({ status: 'anonymous', session: null, mahasiswa: undefined })
})

it('a voter without a profile, or without a name in it, is shown by username', () => {
  expect(shown({ id: 2, username: '2000000001', role: 'STUDENT' }).mahasiswa).toEqual({ nama: '2000000001', nim: '2000000001' })
  expect(shown({ id: 2, username: '2000000001', role: 'STUDENT', profile: { faculty_name: 'Teknik' } }).mahasiswa).toMatchObject({ nama: '2000000001', fakultas: 'Teknik' })
})

it('a voter with a profile is shown by name', () => {
  expect(shown({ id: 2, username: '2000000001', role: 'STUDENT', profile: { name: 'Ani', faculty_name: 'Teknik', study_program_name: 'Informatika' } }).mahasiswa).toEqual({
    nama: 'Ani',
    nim: '2000000001',
    fakultas: 'Teknik',
    prodi: 'Informatika',
  })
})
