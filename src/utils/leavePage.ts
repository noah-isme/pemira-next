/** Leaves with a full page load. */
export const openPage = (path: string): void => window.location.assign(path)

/** Loads the page anew: nothing that is on the screen or in the memory of the page survives. */
export const reloadPage = (): void => window.location.reload()
