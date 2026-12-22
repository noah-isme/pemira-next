import { useCallback, useEffect, useRef, useState } from 'react'
import { BrowserQRCodeReader } from '@zxing/library'
import { cameraBlockedByPage } from '../utils/cameraPage'

const SCAN_EVERY_MS = 250

/**
 * `denied`: the user (or the site settings) refused; `blocked`: this document was served without camera access;
 * `insecure`: no HTTPS; `unavailable`: no camera, camera in use, or a browser without camera access.
 */
export type CameraProblem = 'denied' | 'blocked' | 'insecure' | 'unavailable'
export type CameraState = 'idle' | 'starting' | 'running' | CameraProblem

const problemOf = (e: unknown): CameraProblem => {
  const name = (e as { name?: string } | null)?.name
  if (name !== 'NotAllowedError' && name !== 'PermissionDeniedError') return 'unavailable'
  return cameraBlockedByPage() ? 'blocked' : 'denied'
}

const stopTracks = (stream: MediaStream) => stream.getTracks().forEach((track) => track.stop())

/**
 * Reads QR codes from the rear camera until stopped, and calls `onText` for every sighting (docs/tps-flow.md 10).
 * The camera is released on unmount, on `pagehide` and while the tab is hidden, and comes back with the tab.
 */
export function useQrScanner(onText: (text: string) => void) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const live = useRef<{ reader: BrowserQRCodeReader | null; stream: MediaStream | null } | null>(null)
  const wanted = useRef(false)
  const listener = useRef(onText)
  const [state, setState] = useState<CameraState>('idle')
  const [torch, setTorch] = useState<{ on: boolean } | null>(null)

  useEffect(() => {
    listener.current = onText
  }, [onText])

  const release = useCallback(() => {
    const session = live.current
    live.current = null
    session?.reader?.reset()
    if (session?.stream) stopTracks(session.stream)
    setTorch(null)
  }, [])

  const start = useCallback(async () => {
    wanted.current = true
    release()
    if (!navigator.mediaDevices?.getUserMedia) {
      setState(window.isSecureContext ? 'unavailable' : 'insecure')
      return
    }
    // A reader restarted after reset() can end up with two loops, so every start has its own.
    const session: NonNullable<typeof live.current> = { reader: null, stream: null }
    live.current = session
    setState('starting')
    try {
      // `ideal`, so a device with only a front camera works too. Devices are never listed: iOS shows none before permission.
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } } })
      if (live.current !== session || !videoRef.current) return stopTracks(stream)
      session.stream = stream
      session.reader = new BrowserQRCodeReader(SCAN_EVERY_MS)
      const capabilities = stream.getVideoTracks()[0]?.getCapabilities?.() as { torch?: boolean } | undefined
      setTorch(capabilities?.torch ? { on: false } : null)
      setState('running')
      await session.reader.decodeFromStream(stream, videoRef.current, (result) => {
        if (result && live.current === session) listener.current(result.getText())
      })
    } catch (e) {
      if (live.current !== session) return
      release()
      setState(problemOf(e))
    }
  }, [release])

  const stop = useCallback(() => {
    wanted.current = false
    release()
    setState('idle')
  }, [release])

  const toggleTorch = useCallback(async () => {
    const track = live.current?.stream?.getVideoTracks()[0]
    if (!track || !torch) return
    const on = !torch.on
    try {
      await track.applyConstraints({ advanced: [{ torch: on } as MediaTrackConstraintSet] })
      setTorch({ on })
    } catch {
      setTorch(null)
    }
  }, [torch])

  useEffect(() => {
    let mounted = true
    // Without a tap only when the browser is known not to ask; elsewhere the query is unknown or says "prompt".
    void Promise.resolve()
      .then(() => navigator.permissions.query({ name: 'camera' as PermissionName }))
      .then((permission) => {
        if (mounted && permission.state === 'granted' && !wanted.current && !document.hidden) void start()
      })
      .catch(() => {})

    const onVisibility = () => {
      if (!document.hidden) {
        if (wanted.current && !live.current) void start()
      } else if (live.current) {
        release()
        setState('idle')
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', release)
    return () => {
      mounted = false
      wanted.current = false
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', release)
      release()
    }
  }, [release, start])

  return { videoRef, state, torch, start, stop, toggleTorch }
}

export type QrScanner = ReturnType<typeof useQrScanner>
