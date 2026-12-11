import type { MediaFit } from './public-api';

export const U8G2_ANIMATION_LIMITS = { width: 256, height: 128, fps: 30, frames: 1800 } as const;

const DEFAULT_ANIMATION_SECONDS = 60;

export interface U8g2AnimationOptions {
  width: number;
  height: number;
  fps: number;
  maxFrames: number;
  dither: boolean;
  threshold: number;
}

export interface U8g2AnimationDecodeRequest extends U8g2AnimationOptions {
  type: 'decode';
  requestId: number;
  fileName: string;
  mimeType: string;
  buffer: ArrayBuffer;
  fit?: MediaFit;
}

export interface U8g2AnimationDecodeResult extends U8g2AnimationOptions {
  schemaVersion: 1;
  encoding: 'xbm-lsb-row-v1';
  frames: Uint8Array[];
  sourceName: string;
  sourceType: string;
}

/** Match the OLED field's normalization for saved values and JSON declarations. */
export function normalizeU8g2AnimationOptions(input: Partial<Record<keyof U8g2AnimationOptions, unknown>> = {},
  fallback?: Readonly<U8g2AnimationOptions>): U8g2AnimationOptions {
  const integer = (value: unknown, defaultValue: number, low: number, high: number) => {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(high, Math.max(low, Math.floor(number))) : defaultValue;
  };
  const fps = integer(input.fps, fallback?.fps ?? 10, 1, U8G2_ANIMATION_LIMITS.fps);
  const maxFrames = fallback?.maxFrames ?? Math.min(U8G2_ANIMATION_LIMITS.frames, fps * DEFAULT_ANIMATION_SECONDS);
  return {
    width: integer(input.width, fallback?.width ?? 128, 1, U8G2_ANIMATION_LIMITS.width),
    height: integer(input.height, fallback?.height ?? 64, 1, U8G2_ANIMATION_LIMITS.height),
    fps,
    maxFrames: integer(input.maxFrames, maxFrames, 1, U8G2_ANIMATION_LIMITS.frames),
    dither: typeof input.dither === 'boolean' ? input.dither : fallback?.dither ?? !!input.dither,
    threshold: integer(input.threshold, fallback?.threshold ?? 127, 0, 255),
  };
}
