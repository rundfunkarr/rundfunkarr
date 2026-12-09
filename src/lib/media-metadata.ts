import { z } from "zod";

const MAX_CHANNEL_LENGTH = 100;

export const mediaMetadataSchema = z
  .object({
    subtitleUrl: z
      .string()
      .url()
      .max(4096)
      .refine((url) => /^https?:\/\//i.test(url))
      .optional(),
    audioLanguage: z
      .string()
      .regex(/^[a-z]{3}$/)
      .optional(),
    /** Broadcaster, e.g. "ARD" or "ZDF"; only used for display in notifications. */
    channel: z
      .string()
      .min(1)
      .max(MAX_CHANNEL_LENGTH)
      .regex(/^[^\x00-\x1f\x7f]+$/)
      .optional(),
  })
  .strict();
export type MediaMetadata = z.infer<typeof mediaMetadataSchema>;

/** Cleans a broadcaster name so it always passes the schema; invalid metadata is dropped as a whole. */
function channelName(channel: string | undefined): string {
  return (channel ?? "")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim()
    .slice(0, MAX_CHANNEL_LENGTH)
    .trim();
}

export function mediaMetadata(item: {
  url_subtitle?: string;
  audioLanguage?: string;
  channel?: string;
}): MediaMetadata {
  const channel = channelName(item.channel);
  const parsed = mediaMetadataSchema.safeParse({
    ...(item.url_subtitle ? { subtitleUrl: item.url_subtitle } : {}),
    ...(item.audioLanguage ? { audioLanguage: item.audioLanguage } : {}),
    ...(channel ? { channel } : {}),
  });
  return parsed.success ? parsed.data : {};
}

export function parseMediaMetadata(json: string | null | undefined): MediaMetadata {
  try {
    return mediaMetadataSchema.parse(JSON.parse(json || "{}"));
  } catch {
    return {};
  }
}

// Sign language versions differ only by the interpreter in the picture and carry no other marker
export function isSignLanguageVersion(title: string): boolean {
  return /Gebärdensprache|\(DGS\)/i.test(title);
}

export type AudioVariant = "standard" | "original" | "description" | "signLanguage";
export const AUDIO_VARIANTS: readonly AudioVariant[] = [
  "standard",
  "original",
  "description",
  "signLanguage",
];

export function audioVariant(title: string): AudioVariant {
  if (/Audiodeskription|Hörfassung|\(AD\)/i.test(title)) return "description";
  if (isSignLanguageVersion(title)) return "signLanguage";
  if (/Originalfassung|Originalversion|Originalton|\b(?:OV|OmU)\b/i.test(title)) return "original";
  return "standard";
}

/**
 * Variants chosen in the matching.audioVariant setting: "all", one variant or a
 * comma-separated list such as "standard,original". Nothing recognised means all.
 */
export function selectedAudioVariants(setting: string | null | undefined): AudioVariant[] {
  const values = (setting || "").split(",").map((value) => value.trim());
  const selected = AUDIO_VARIANTS.filter((variant) => values.includes(variant));
  return selected.length > 0 ? selected : [...AUDIO_VARIANTS];
}

/** Setting value for a selection; selecting every variant is stored as "all". */
export function audioVariantSetting(selected: readonly AudioVariant[]): string {
  const ordered = AUDIO_VARIANTS.filter((variant) => selected.includes(variant));
  return ordered.length === 0 || ordered.length === AUDIO_VARIANTS.length
    ? "all"
    : ordered.join(",");
}

export function matchesAudioVariant(title: string, preference: string | null): boolean {
  return selectedAudioVariants(preference).includes(audioVariant(title));
}

/** Language part of a release name. AD marks audio description and DGS sign language versions, which otherwise look identical. */
export function releaseAudioTag(title: string): string {
  const variant = audioVariant(title);
  if (variant === "original") return "ORIGINAL";
  if (variant === "signLanguage") return "GERMAN.DGS";
  return variant === "description" ? "GERMAN.AD" : "GERMAN";
}

export function mediaMetadataComment(item: {
  url_subtitle?: string;
  audioLanguage?: string;
  channel?: string;
}): string {
  const text = `rundfunkarr-media:${JSON.stringify(mediaMetadata(item))}`;
  return btoa(String.fromCharCode(...new TextEncoder().encode(text)));
}
