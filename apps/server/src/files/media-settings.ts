// Media processing settings (ADR-0072): what the worker makes from a video, as data an administrator edits.
// The settings themselves are declared in settings.ts; this file turns them into the numbers ffmpeg needs.

/** Output size caps: the long side and the short side of the frame, whatever its orientation. */
export const VIDEO_SIZES = {
  "720p": { long: 1280, short: 720, maxrate: 8_000 },
  "1080p": { long: 1920, short: 1080, maxrate: 16_000 },
  "1440p": { long: 2560, short: 1440, maxrate: 25_000 },
  "2160p": { long: 3840, short: 2160, maxrate: 40_000 },
} as const;

export type VideoSize = keyof typeof VIDEO_SIZES;

/** x264 presets offered: slower ones compress better for the same quality and take longer. */
export const VIDEO_PRESETS = ["veryfast", "faster", "fast", "medium", "slow"] as const;
export type VideoPreset = (typeof VIDEO_PRESETS)[number];

export const isVideoSize = (v: unknown): v is VideoSize => typeof v === "string" && Object.hasOwn(VIDEO_SIZES, v);
export const isVideoPreset = (v: unknown): v is VideoPreset => typeof v === "string" && (VIDEO_PRESETS as readonly string[]).includes(v);

/** Everything the worker reads to make a video's renditions. */
export interface MediaOptions {
  /** Long and short side caps of the web version. */
  long: number;
  short: number;
  crf: number;
  preset: VideoPreset;
  /** Peak bitrate in kbit/s; the decoder buffer is twice that. */
  maxrate: number;
  keyframeSeconds: number;
  /** AAC bitrate in kbit/s. */
  audioBitrate: number;
  /** Where the poster frame is taken, in percent of the duration. */
  posterPosition: number;
  posterWidth: number;
  filmstripFrames: number;
  filmstripTileWidth: number;
  /** Filmstrip tiles per row: a layout detail, stored with the sprite, not a setting. */
  filmstripColumns: number;
}

type MediaSettings = {
  "media.videoSize": string;
  "media.videoQuality": number;
  "media.videoPreset": string;
  "media.videoMaxBitrate": number;
  "media.videoKeyframeSeconds": number;
  "media.audioBitrate": number;
  "media.posterPosition": number;
  "media.posterWidth": number;
  "media.filmstripFrames": number;
  "media.filmstripTileWidth": number;
};

/** The options for a set of loaded settings; a 0 maximum bitrate means the size's own cap. */
export function mediaOptions(s: MediaSettings): MediaOptions {
  const size = VIDEO_SIZES[isVideoSize(s["media.videoSize"]) ? s["media.videoSize"] : "1080p"];
  return {
    long: size.long,
    short: size.short,
    crf: s["media.videoQuality"],
    preset: isVideoPreset(s["media.videoPreset"]) ? s["media.videoPreset"] : "faster",
    maxrate: s["media.videoMaxBitrate"] > 0 ? s["media.videoMaxBitrate"] : size.maxrate,
    keyframeSeconds: s["media.videoKeyframeSeconds"],
    audioBitrate: s["media.audioBitrate"],
    posterPosition: s["media.posterPosition"],
    posterWidth: s["media.posterWidth"],
    filmstripFrames: s["media.filmstripFrames"],
    filmstripTileWidth: s["media.filmstripTileWidth"],
    filmstripColumns: 10,
  };
}
