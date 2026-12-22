import type { Page } from "@playwright/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QRCodeSVG } from "qrcode.react";

type CameraWindow = { __e2eCameraShow?: (markup: string) => void };

/** SVG markup of a QR code for `text` (with the quiet zone a decoder needs). */
export function qrSvg(text: string, size = 480): string {
  const markup = renderToStaticMarkup(
    createElement(QRCodeSVG, { value: text, size, marginSize: 4, level: "M", bgColor: "#ffffff", fgColor: "#000000" }),
  );
  // React omits the namespace; without it the browser refuses to render the string as a standalone SVG image.
  return markup.replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" ');
}

/**
 * Stubs the camera: `navigator.mediaDevices.getUserMedia` returns a MediaStream captured from a canvas that
 * continuously draws the QR code of `qrText` in changing poses, and `enumerateDevices` reports one camera. The app's zxing
 * reader then decodes the QR exactly as it would from a real camera, without any device or permission.
 * Must be called before the page that opens the camera loads (it installs an init script). `showToCamera` changes
 * what the camera sees. The stub answers for the browser: it knows nothing of permissions or Permissions-Policy
 * (tests/e2e/next/21-tps-camera-policy.spec.ts uses Chromium's own fake device for that).
 */
export async function stubCamera(page: Page, qrText: string | null) {
  const svg = qrText === null ? null : qrSvg(qrText);
  await page.addInitScript((svgMarkup: string | null) => {
    const draw = (): MediaStream => {
      const canvas = document.createElement("canvas");
      canvas.width = 640;
      canvas.height = 640;
      // Keep the canvas attached and referenced: a detached canvas may stop producing frames for its stream.
      canvas.style.cssText = "position:fixed;left:-10000px;top:0;width:640px;height:640px;pointer-events:none";
      (document.body ?? document.documentElement).appendChild(canvas);
      (window as unknown as { __e2eCameraCanvas?: HTMLCanvasElement }).__e2eCameraCanvas = canvas;
      const ctx = canvas.getContext("2d")!;
      // captureStream(0): frames are pushed explicitly with requestFrame() after every repaint, so the video
      // element always receives frames regardless of compositor timing.
      const stream = canvas.captureStream(0);
      const track = stream.getVideoTracks()[0] as MediaStreamTrack & { requestFrame?: () => void };
      let img: HTMLImageElement | null = null;
      let frame = 0;
      const paint = () => {
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        // Size and angle drift from frame to frame, as in a hand. zxing cannot read some 6% of the voter QR codes in one
        // given pose, so a still picture of such a code was never read; which codes those are changes with the pose.
        frame++;
        const size = 470 + 40 * Math.sin(frame * 0.7);
        const angle = 0.12 * Math.sin(frame * 1.1);
        if (img?.complete && img.naturalWidth > 0) {
          ctx.save();
          ctx.translate(canvas.width / 2, canvas.height / 2);
          ctx.rotate(angle);
          ctx.drawImage(img, -size / 2, -size / 2, size, size);
          ctx.restore();
        }
        track.requestFrame?.();
      };
      const show = (markup: string) => {
        img = new Image();
        img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(markup);
      };
      (window as unknown as CameraWindow).__e2eCameraShow = show;
      if (svgMarkup) show(svgMarkup);
      paint();
      setInterval(paint, 100);
      return stream;
    };
    const md = navigator.mediaDevices ?? ((navigator as unknown as { mediaDevices: object }).mediaDevices = {});
    Object.assign(md, {
      getUserMedia: async () => draw(),
      enumerateDevices: async () => [{ deviceId: "e2e-camera", kind: "videoinput", label: "e2e stub camera", groupId: "e2e" }],
    });
  }, svg);
}

/** Holds another QR (SVG markup) in front of the stubbed camera, which must be running. */
export async function showToCamera(page: Page, markup: string) {
  await page.waitForFunction(() => !!(window as unknown as CameraWindow).__e2eCameraShow);
  await page.evaluate((m) => (window as unknown as CameraWindow).__e2eCameraShow!(m), markup);
}
