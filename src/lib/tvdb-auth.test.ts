import { describe, expect, it } from "vitest";
import { buildTvdbLoginPayload, isTvdbCredentialSettingKey, isTvdbV4KeyFormat } from "./tvdb-auth";

describe("buildTvdbLoginPayload", () => {
  it("builds a payload for project API keys without a PIN", () => {
    expect(buildTvdbLoginPayload("project-api-key")).toEqual({ apikey: "project-api-key" });
  });

  it("includes the PIN when one is provided", () => {
    expect(buildTvdbLoginPayload("subscriber-api-key", "1234")).toEqual({
      apikey: "subscriber-api-key",
      pin: "1234",
    });
  });

  it("omits blank or whitespace-only PIN values", () => {
    expect(buildTvdbLoginPayload("project-api-key", "   ")).toEqual({
      apikey: "project-api-key",
    });
  });

  it("trims pasted credentials", () => {
    expect(buildTvdbLoginPayload("  project-api-key  ", "  1234  ")).toEqual({
      apikey: "project-api-key",
      pin: "1234",
    });
  });

  it("returns null when no API key is provided", () => {
    expect(buildTvdbLoginPayload("   ", "1234")).toBeNull();
  });
});

describe("isTvdbCredentialSettingKey", () => {
  it("matches the TVDB credential settings", () => {
    expect(isTvdbCredentialSettingKey("api.tvdb.key")).toBe(true);
    expect(isTvdbCredentialSettingKey("api.tvdb.pin")).toBe(true);
  });

  it("does not match unrelated settings", () => {
    expect(isTvdbCredentialSettingKey("api.tmdb.key")).toBe(false);
  });
});

describe("isTvdbV4KeyFormat", () => {
  it("accepts UUID-shaped v4 keys, also with pasted whitespace or upper case", () => {
    expect(isTvdbV4KeyFormat("0a1b2c3d-4e5f-6789-abcd-ef0123456789")).toBe(true);
    expect(isTvdbV4KeyFormat("  0A1B2C3D-4E5F-6789-ABCD-EF0123456789 ")).toBe(true);
  });

  it.each(["0123456789ABCDEF", "0123456789abcdef0123456789abcdef", "project-api-key", ""])(
    "flags %j as not a v4 key",
    (key) => {
      expect(isTvdbV4KeyFormat(key)).toBe(false);
    }
  );
});
