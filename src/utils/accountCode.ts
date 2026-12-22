/**
 * Activation and reset codes as people read and type them; shared by the server and the pages.
 * A code is 12 characters of a 32-symbol alphabet without 0/O and 1/I (60 bits), shown in groups of four.
 */
export const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
export const CODE_LENGTH = 12

const CODE_RE = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`)

/** The code without separators and in upper case, or null if the text cannot be a code. */
export const normaliseCode = (text: string): string | null => {
  const code = text.normalize('NFKC').toUpperCase().replace(/[\s\p{Pd}]+/gu, '')
  return CODE_RE.test(code) ? code : null
}

/** ABCD-EFGH-JKLM */
export const formatCode = (code: string): string => code.replace(/(.{4})(?=.)/g, '$1-')

/** The set-password link. Identifier and code are in the fragment, which browsers never send to a server. */
export const setPasswordLink = (origin: string, identifier: string, code: string): string =>
  `${origin}/reset-password#${new URLSearchParams({ id: identifier, code })}`

/** Identifier and code of `location.hash`; null when it carries neither. */
export const parseSetPasswordFragment = (hash: string): { identifier: string; code: string } | null => {
  const params = new URLSearchParams(hash.replace(/^#/, ''))
  const identifier = params.get('id') ?? ''
  const code = params.get('code') ?? ''
  return identifier || code ? { identifier, code } : null
}
