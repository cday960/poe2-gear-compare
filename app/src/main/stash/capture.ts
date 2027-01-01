// A picture of the game's window, for reading a stash tab. Taken once per key press; it stays on this PC.
import { desktopCapturer, nativeImage, screen, type NativeImage } from "electron";
import { gameArea } from "../win32";
import type { Picture } from "./read";

/** Undefined when the game isn't in front. */
export async function captureGame(): Promise<NativeImage | undefined> {
  const area = gameArea();
  if (!area) return undefined;
  const display = screen.getDisplayNearestPoint(screen.screenToDipPoint({ x: area.x + area.width / 2, y: area.y + area.height / 2 }));
  const whole = screen.dipToScreenRect(null, display.bounds);
  const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: whole.width, height: whole.height } });
  const source = sources.find((s) => s.display_id === String(display.id)) ?? (sources.length === 1 ? sources[0] : undefined);
  if (!source || source.thumbnail.isEmpty()) throw new Error("Windows didn't give a picture of the screen.");
  const shot = source.thumbnail;
  const size = shot.getSize();
  // Normally 1: only if the picture came in another size than asked for.
  const scale = size.width / whole.width;
  const x = Math.max(0, Math.round((area.x - whole.x) * scale)), y = Math.max(0, Math.round((area.y - whole.y) * scale));
  return shot.crop({ x, y, width: Math.min(size.width - x, Math.round(area.width * scale)), height: Math.min(size.height - y, Math.round(area.height * scale)) });
}

export function pictureOf(image: NativeImage): Picture {
  const { width, height } = image.getSize();
  const from = image.toBitmap();
  const rgb = new Uint8Array(width * height * 3);
  // Blue, green, red, alpha.
  for (let i = 0, j = 0; j < rgb.length; i += 4, j += 3) {
    rgb[j] = from[i + 2];
    rgb[j + 1] = from[i + 1];
    rgb[j + 2] = from[i];
  }
  return { width, height, rgb };
}

export function pngOf({ width, height, rgb }: Picture): Buffer {
  const to = Buffer.alloc(width * height * 4, 255);
  for (let i = 0, j = 0; j < rgb.length; i += 4, j += 3) {
    to[i] = rgb[j + 2];
    to[i + 1] = rgb[j + 1];
    to[i + 2] = rgb[j];
  }
  return nativeImage.createFromBitmap(to, { width, height }).toPNG();
}
