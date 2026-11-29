import { beforeEach, afterEach, expect, it, vi } from "vitest";
import {
  searchVideos,
  getLatestVideos,
  getMediaComposition,
  clearTokenCache,
  getBestStreamUrl,
  type SrgssrMediaComposition,
} from "./srgssr-api";

vi.mock("@/lib/settings", () => ({ getSetting: vi.fn(async () => "fixture") }));
const fetchMock = vi.fn();
beforeEach(() => {
  clearTokenCache();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockResolvedValueOnce(
    Response.json({ access_token: "fixture-token", expires_in: 3600 })
  );
});
afterEach(() => vi.unstubAllGlobals());

const show = { id: "78a6014e-8058-4bdd-88aa-824f846ca6f0", title: "Kassensturz" };
const segment = { ...validVideoBase(), urn: "urn:srf:video:segment", duration: 600000 };
const episodes = (fullLengthUrn = "urn:srf:video:sample") => ({
  show,
  episodeList: [
    {
      id: "episode",
      title: "Kassensturz vom 10.11.2026",
      publishedDate: "2026-11-10T21:10:00+01:00",
      fullLengthUrn,
      mediaList: [validVideoBase(), segment],
    },
  ],
});

it("searches shows, then returns the full-length video of each latest episode", async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({
      searchResultShowList: [show, { id: "other", title: "Puls" }],
    })
  );
  fetchMock.mockResolvedValueOnce(Response.json(episodes()));
  expect(await searchVideos("kassensturz", "SRF", 10000)).toEqual([
    {
      ...validVideoBase(),
      show,
      episode: {
        id: "episode",
        title: "Kassensturz vom 10.11.2026",
        publishedDate: "2026-11-10T21:10:00+01:00",
      },
    },
  ]);
  expect(fetchMock.mock.calls.map(([url]) => url).slice(1)).toEqual([
    "https://api.srgssr.ch/videometadata/v2/tv_shows?bu=srf&q=kassensturz&pageSize=10",
    // Shows whose title does not contain the query are not requested.
    `https://api.srgssr.ch/videometadata/v2/latest_episodes/shows/${show.id}?bu=srf&pageSize=100`,
  ]);
});

it("falls back to the longest video when an episode has no matching full-length URN", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ SearchResultListShow: [show] }));
  fetchMock.mockResolvedValueOnce(Response.json(episodes("urn:srf:video:missing")));
  expect((await searchVideos("Kassensturz")).map((item) => item.urn)).toEqual([
    "urn:srf:video:sample",
  ]);
});

it("uses latest episodes for RSS and resolves compositions from stable URNs", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ mediaList: [] }));
  expect(await getLatestVideos()).toEqual([]);
  expect(fetchMock.mock.calls[1][0]).toContain("/videometadata/v2/latest_episodes?bu=srf");
  fetchMock.mockResolvedValueOnce(Response.json({ chapterList: [] }));
  await getMediaComposition("urn:srf:video:11111111-1111-4111-8111-111111111111");
  expect(fetchMock.mock.calls[2][0]).toBe(
    "https://api.srgssr.ch/videometadata/v2/11111111-1111-4111-8111-111111111111/mediaComposition?bu=srf"
  );
});

it("does not report malformed responses or API outages as successful empty searches", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ unexpected: [] }));
  await expect(searchVideos("test")).rejects.toThrow("Invalid SRF show response");
  fetchMock.mockResolvedValueOnce(new Response("unavailable", { status: 404 }));
  await expect(searchVideos("test")).rejects.toThrow("SRF show search failed");
  fetchMock.mockResolvedValueOnce(Response.json({ searchResultShowList: [show] }));
  fetchMock.mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
  await expect(searchVideos("Kassensturz")).rejects.toThrow("SRF show episodes failed");
});

function validVideoBase() {
  return {
    id: "sample",
    mediaType: "VIDEO",
    title: "News",
    urn: "urn:srf:video:sample",
    date: "2026-09-16T12:00:00Z",
    duration: 1800000,
  };
}
const validVideo = validVideoBase();
it.each([
  null,
  { ...validVideo, title: null },
  { ...validVideo, urn: "broken" },
  { ...validVideo, date: "invalid" },
  { ...validVideo, duration: "1800" },
])("rejects invalid video entries in both episode and latest responses: %j", async (item) => {
  fetchMock.mockResolvedValueOnce(Response.json({ searchResultShowList: [show] }));
  fetchMock.mockResolvedValueOnce(
    Response.json({ show, episodeList: [{ id: "episode", title: "News", mediaList: [item] }] })
  );
  await expect(searchVideos("Kassensturz")).rejects.toThrow("Invalid SRF show episodes response");
  fetchMock.mockResolvedValueOnce(Response.json({ mediaList: [item] }));
  await expect(getLatestVideos()).rejects.toThrow("Invalid SRF latest episodes response");
});
it("allows audio entries to be skipped without requiring video fields", async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({ mediaList: [{ mediaType: "AUDIO" }, validVideo] })
  );
  expect(await getLatestVideos()).toEqual([{ mediaType: "AUDIO" }, validVideo]);
});

it.each([
  ["low", "SD"],
  ["standard", "HQ"],
  ["high", "HD"],
] as const)("selects %s SRF resources before downloading", (quality, expected) => {
  const composition = {
    chapterUrn: "urn:srf:video:sample",
    chapterList: [
      {
        urn: "urn:srf:video:sample",
        resourceList: ["HD", "HQ", "SD"].map((level) => ({
          protocol: "HLS",
          quality: level,
          url: `https://example.org/${level}.m3u8`,
        })),
      },
    ],
  } as SrgssrMediaComposition;
  expect(getBestStreamUrl(composition, quality)).toBe(`https://example.org/${expected}.m3u8`);
});

it("rejects non-HLS SRF resources instead of bypassing the streaming downloader", () => {
  const composition = {
    chapterUrn: "urn:srf:video:sample",
    chapterList: [
      {
        urn: "urn:srf:video:sample",
        resourceList: [{ protocol: "HTTPS", quality: "HD", url: "https://example.org/video.mp4" }],
      },
    ],
  } as SrgssrMediaComposition;
  expect(getBestStreamUrl(composition)).toBeNull();
});
