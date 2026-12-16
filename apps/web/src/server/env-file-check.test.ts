import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("Uhrzeit der Vollprüfung", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("DATABASE_URL", "postgres://localhost/haben_test");
    vi.stubEnv("BETTER_AUTH_SECRET", "x".repeat(32));
    vi.stubEnv("BETTER_AUTH_URL", "https://haben.example.de");
    vi.stubEnv("HABEN_ENCRYPTION_KEY", Buffer.alloc(32).toString("base64"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["2:00", "24:00", "02:60", "02", "02:03:04", " 12:00"])("bricht den Start bei FILE_CHECK_TIME=%s mit Hinweis auf das Format ab", async (wert) => {
    vi.stubEnv("FILE_CHECK_TIME", wert);
    const { env } = await import("./env.ts");
    expect(() => env()).toThrow(/FILE_CHECK_TIME[\s\S]*HH:MM/);
  });

  it.each(["", "00:00", "02:30", "23:59"])("liest FILE_CHECK_TIME=%s", async (wert) => {
    vi.stubEnv("FILE_CHECK_TIME", wert);
    const { env } = await import("./env.ts");
    expect(env().FILE_CHECK_TIME).toBe(wert || undefined);
  });
});
