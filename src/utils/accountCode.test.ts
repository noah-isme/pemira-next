import { describe, expect, test } from 'vitest'
import { CODE_ALPHABET, formatCode, normaliseCode, parseSetPasswordFragment, setPasswordLink } from './accountCode'

describe('account codes', () => {
  test('32 distinct symbols, none of 0 O 1 I', () => {
    expect(new Set(CODE_ALPHABET).size).toBe(32)
    expect(CODE_ALPHABET).not.toMatch(/[01OI]/)
  })

  test('shown in groups of four; any typed spelling gives the same code', () => {
    expect(formatCode('ABCDEFGH2345')).toBe('ABCD-EFGH-2345')
    for (const typed of ['ABCD-EFGH-2345', ' abcd efgh 2345 ', 'abcdefgh2345', 'ABCD\u2013EFGH\u20142345']) expect(normaliseCode(typed)).toBe('ABCDEFGH2345')
    for (const bad of ['', 'ABCD-EFGH', 'ABCD-EFGH-23456', 'ABCD-EFGH-2340', 'ABCD_EFGH_2345']) expect(normaliseCode(bad)).toBeNull()
  })

  test('the link carries identifier and code in the fragment only', () => {
    const link = new URL(setPasswordLink('https://pemira.example.test', '19/2000 & 1', 'ABCDEFGH2345'))
    expect(link.pathname + link.search).toBe('/reset-password')
    expect(parseSetPasswordFragment(link.hash)).toEqual({ identifier: '19/2000 & 1', code: 'ABCDEFGH2345' })
    expect(parseSetPasswordFragment('')).toBeNull()
    expect(parseSetPasswordFragment('#section')).toBeNull()
  })
})
