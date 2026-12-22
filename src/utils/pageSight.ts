/** Puts the page out of sight, or back. A browser that keeps a picture or a copy of a page then keeps an empty one. */
export const showPage = (visible: boolean): void => document.documentElement.style.setProperty('visibility', visible ? '' : 'hidden')

/** How long to wait for a frame that may never come: a hidden tab draws none, and a tab can be hidden while it waits. */
const FRAME_WAIT_MS = 250

/**
 * Hides the page and resolves once the empty page has been drawn, so that the preview a phone shows while the user
 * swipes back is empty too. In a tab nobody sees, no frame is waited for.
 */
export function hidePageAndPaint(): Promise<void> {
  showPage(false)
  if (document.hidden) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, FRAME_WAIT_MS)
    // The first callback runs before the frame is drawn, the second after it.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        clearTimeout(timer)
        resolve()
      }),
    )
  })
}
