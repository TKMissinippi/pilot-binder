// Made-up camera feeds for the scanner checks: a document lying on a desk, as a Y4M video file that Chromium's
// fake camera plays (--use-file-for-fake-video-capture). Built from the same scenes as the unit tests.
import fs from 'node:fs';
import { scene, type SceneOpts } from '../test/scenes';

/** Writes `frames` copies of one scene as a 4:2:0 Y4M file. */
export function writeY4m(file: string, o: SceneOpts, frames = 6) {
  const { w, h } = o;
  const px = scene(o);
  const Y = Buffer.alloc(w * h), U = Buffer.alloc((w / 2) * (h / 2)), V = Buffer.alloc((w / 2) * (h / 2));
  for (let i = 0; i < w * h; i++) Y[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
  for (let y = 0; y < h / 2; y++) for (let x = 0; x < w / 2; x++) {
    const i = ((y * 2) * w + x * 2) * 4, r = px[i], g = px[i + 1], b = px[i + 2];
    U[y * (w / 2) + x] = Math.max(0, Math.min(255, 128 - 0.168736 * r - 0.331264 * g + 0.5 * b));
    V[y * (w / 2) + x] = Math.max(0, Math.min(255, 128 + 0.5 * r - 0.418688 * g - 0.081312 * b));
  }
  const frame = Buffer.concat([Buffer.from('FRAME\n'), Y, U, V]);
  fs.writeFileSync(file, Buffer.concat([Buffer.from(`YUV4MPEG2 W${w} H${h} F10:1 Ip A1:1 C420jpeg\n`), ...Array(frames).fill(frame)]));
}

/** RGBA pixels of a scene, for turning into a JPEG "photo" in the browser. */
export const scenePixels = (o: SceneOpts) => scene(o);
