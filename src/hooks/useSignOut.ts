import { useCallback } from 'react'
import { usePopup } from '../components/Popup'
import { useToast } from '../components/Toast'
import { signOut } from '../state/session'
import { openPage, reloadPage } from '../utils/leavePage'
import { hidePageAndPaint, showPage } from '../utils/pageSight'
import { giveUpUnsaved, unsavedQuestion } from './useUnsaved'

/** A page still here this long after it was to be left stays: the browser gave the navigation up. */
const NAVIGATION_WAIT_MS = 10_000
/** The same once the browser has asked whether to leave. Its question stops the clock, so this counts from the answer. */
const ANSWERED_WAIT_MS = 1000

/** Leaves the hidden page. If that does not happen, the page is shown again instead of staying blank. */
function leaveHidden(path: string): void {
  let timer = setTimeout(() => showPage(true), NAVIGATION_WAIT_MS)
  window.addEventListener('pagehide', () => clearTimeout(timer), { once: true })
  // Registered last, so it sees whether anything on the page made the browser ask.
  window.addEventListener(
    'beforeunload',
    (e) => {
      if (!e.defaultPrevented) return
      clearTimeout(timer)
      timer = setTimeout(() => showPage(true), ANSWERED_WAIT_MS)
    },
    { once: true },
  )
  // "Back" may bring this page back from memory as it was left, hidden; pages without a guard have nothing else to undo it.
  window.addEventListener('pageshow', (e) => e.persisted && reloadPage())
  openPage(path)
}

/**
 * Every sign-out button: ask first if the page holds something that would be lost (staying keeps the session and the
 * page), end the session on the server, then put the page out of sight and leave with a full page load.
 */
export function useSignOut(): (redirectTo: string) => Promise<void> {
  const { showToast } = useToast()
  const { showPopup } = usePopup()
  return useCallback(
    async (redirectTo: string) => {
      const question = unsavedQuestion()
      if (question) {
        const go = await showPopup({ title: 'Keluar dari halaman ini?', message: question, type: 'warning', confirmText: 'Ya, Keluar', cancelText: 'Tetap di Sini' })
        if (!go) return
      }
      try {
        await signOut()
      } catch (err) {
        console.error('Sign-out failed', err)
        showToast('Gagal keluar, Anda masih masuk. Periksa koneksi lalu coba lagi.', 'error')
        return
      }
      giveUpUnsaved()
      await hidePageAndPaint()
      leaveHidden(redirectTo)
    },
    [showToast, showPopup],
  )
}
