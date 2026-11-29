import { matchesAudioVariant } from "@/lib/media-metadata";
import {
  queryMediathekView,
  type MediathekQueryField,
  type MediathekQueryOptions,
} from "@/lib/mediathek-client";
import { getSetting } from "@/lib/settings";
import { srfProvider } from "@/providers/srf";
import type { ApiResultItem } from "@/types";
import { createLogger } from "@/lib/logger";

const log = createLogger("ContentSearch");

const partialResults = new WeakSet<ApiResultItem[]>();

/**
 * True when at least one enabled source failed and the results only contain
 * the remaining sources. Such results are usable but must not be cached.
 */
export function isPartialContent(results: ApiResultItem[]): boolean {
  return partialResults.has(results);
}

/** Shared source for UI, Newznab and ruleset discovery, before episode/movie matching. */
export async function queryContent(
  queries: MediathekQueryField[],
  size: number,
  {
    deduplicate,
    requireComplete,
    ...mediathekOptions
  }: MediathekQueryOptions & {
    deduplicate?: boolean;
    /** Return null instead of partial results when any enabled source fails. */
    requireComplete?: boolean;
  } = {}
): Promise<ApiResultItem[] | null> {
  const [mvSetting, orfSetting, hlsSetting] = await Promise.all([
    getSetting("provider.mediathekview.enabled"),
    getSetting("provider.orf.enabled"),
    getSetting("download.enableHLS"),
  ]);
  const mvEnabled = mvSetting !== "false";
  const orfEnabled = orfSetting === "true" && hlsSetting === "true";
  const variant = await getSetting("matching.audioVariant");
  const srfEnabled = await srfProvider.isEnabled();
  const indexEnabled = mvEnabled || orfEnabled;

  try {
    const [indexed, swiss] = await Promise.all([
      indexEnabled
        ? queryMediathekView(
            !mvEnabled && orfEnabled
              ? [...queries, { fields: ["channel"], query: "ORF" }]
              : queries,
            size,
            mediathekOptions
          ).catch((error: unknown) => {
            log.error("MediathekView failed:", error);
            return null;
          })
        : Promise.resolve([]),
      srfEnabled
        ? srfProvider
            .search({
              query: queries.find((q) => q.fields.includes("topic"))?.query || "",
              limit: Math.min(size, 100),
            })
            .catch((error: unknown) => {
              log.error("SRF failed:", error);
              return null;
            })
        : Promise.resolve([]),
    ]);
    // One failing source must not hide the others, unless every enabled source
    // failed or the caller needs a complete result (e.g. a subscription baseline).
    const failed = Number(indexed === null) + Number(swiss === null);
    const enabled = Number(indexEnabled) + Number(srfEnabled);
    if (failed > 0 && (failed === enabled || requireComplete)) return null;
    const items = (indexed ?? []).filter((item) =>
      /^ORF\b/i.test(item.channel) ? orfEnabled : mvEnabled
    );
    for (const item of swiss ?? []) {
      const converted: ApiResultItem = {
        channel: item.channel,
        topic: item.topic,
        title: item.title,
        description: item.description,
        filmlisteTimestamp: item.timestamp,
        duration: item.duration,
        size: item.size,
        url_website: item.websiteUrl,
        url_image: item.imageUrl,
        url_subtitle: item.subtitleUrl,
        audioLanguage: item.audioLanguage,
        url_video: item.videoUrls.standard,
        url_video_hd: item.videoUrls.high || "",
        url_video_low: item.videoUrls.low || "",
      };
      if (
        queries.every(({ fields, query }) =>
          fields.some((field) =>
            String(converted[field as keyof ApiResultItem] ?? "")
              .toLowerCase()
              .includes(query.toLowerCase())
          )
        )
      )
        items.push(converted);
    }
    // Episode matching may need distinct metadata records for the same video.
    const results =
      deduplicate === false
        ? items
        : [...new Map(items.map((item) => [item.url_video, item])).values()];
    const sortedResults = results
      .filter((item) => matchesAudioVariant(item.title, variant))
      .sort((a, b) => b.filmlisteTimestamp - a.filmlisteTimestamp);
    // Each provider is already bounded. Preserve appended provider candidates
    // until callers finish matching and deduplicating their metadata records.
    const output = deduplicate === false ? sortedResults : sortedResults.slice(0, size);
    if (failed > 0) partialResults.add(output);
    return output;
  } catch (error) {
    log.error("Provider failed:", error);
    return null;
  }
}
