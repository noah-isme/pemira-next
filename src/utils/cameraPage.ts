/**
 * Opens a page that uses the camera with a full page load. `Permissions-Policy` belongs to the document, and every
 * other page is served with `camera=()` (next.config.ts): after a client-side navigation the browser would refuse
 * the camera without asking.
 */
export const openCameraPage = (path: string): void => window.location.assign(path)

/** True when this very document may not use the camera, whatever the user allows. */
export const cameraBlockedByPage = (): boolean => {
  const policy = (document as { featurePolicy?: { allowsFeature?: (name: string) => boolean } }).featurePolicy
  return policy?.allowsFeature?.('camera') === false
}
