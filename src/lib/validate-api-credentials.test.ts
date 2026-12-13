import { afterEach, describe, expect, it, vi } from "vitest";
import { validateApiCredentials } from "./validate-api-credentials";

afterEach(() => vi.unstubAllGlobals());

describe("validateApiCredentials", () => {
  it("posts provider, key and pin to the server-side validator", async () => {
    const fetchMock = vi.fn(async () => Response.json({ valid: true }));
    vi.stubGlobal("fetch", fetchMock);

    expect(await validateApiCredentials("tvdb", "key", "1234")).toEqual({ valid: true });
    expect(fetchMock).toHaveBeenCalledWith("/api/settings/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "tvdb", key: "key", pin: "1234" }),
    });
  });

  it.each([
    ["an error status", () => new Response(null, { status: 500 })],
    ["valid: false", () => Response.json({ valid: false })],
    ["a truthy non-boolean", () => Response.json({ valid: "yes" })],
  ])("reports invalid credentials for %s", async (_label, reply) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply())
    );

    expect(await validateApiCredentials("tmdb", "key")).toEqual({ valid: false });
  });

  it("passes the legacy TVDB key reason through and drops unknown reasons", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ valid: false, reason: "tvdb-legacy-key" }))
        .mockResolvedValueOnce(Response.json({ valid: false, reason: "<b>other</b>" }))
    );

    expect(await validateApiCredentials("tvdb", "key")).toEqual({
      valid: false,
      reason: "tvdb-legacy-key",
    });
    expect(await validateApiCredentials("tvdb", "key")).toEqual({ valid: false });
  });
});
