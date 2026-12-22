import { crc32, deflateSync } from "node:zlib";

type Pixel = [number, number, number];

/** A PNG without any library: `at` gives the colour of each pixel. */
export function png(width: number, height: number, at: (x: number, y: number) => Pixel): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body) >>> 0, body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rows.set(at(x, y), y * (1 + width * 3) + 1 + x * 3);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/** A candidate "photo": coloured noise, about as heavy as a small real photo, and nobody's face. */
export function photo(random: () => number, hue: number): Buffer {
  const base: Pixel = [[200, 90, 60], [60, 140, 90], [70, 90, 190]][hue % 3] as Pixel;
  return png(240, 240, (x, y) => {
    const n = Math.floor(random() * 24) + ((x >> 4) + (y >> 4)) % 2 * 20;
    return base.map((c) => Math.min(255, c + n)) as Pixel;
  });
}

/** A drawn line on the size of the app's signature canvas: a few kilobytes, as a real one. */
export function signature(random: () => number): Buffer {
  const [w, h] = [400, 200];
  const ink = new Set<number>();
  let [x, y] = [30 + random() * 40, 60 + random() * 80];
  let [dx, dy] = [1.2, 0];
  for (let i = 0; i < 900; i++) {
    dy += (random() - 0.5) * 0.9 - (y - h / 2) / 900;
    dx += (random() - 0.48) * 0.5 - (x - w / 2) / 4000;
    [dx, dy] = [Math.max(-2, Math.min(2, dx)), Math.max(-2.5, Math.min(2.5, dy))];
    x = Math.max(4, Math.min(w - 5, x + dx));
    y = Math.max(4, Math.min(h - 5, y + dy));
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) ink.add((Math.round(y) + a) * w + Math.round(x) + b);
  }
  return png(w, h, (px, py) => (ink.has(py * w + px) ? [20, 20, 60] : [255, 255, 255]));
}
