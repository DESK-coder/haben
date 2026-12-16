import { describe, expect, it, vi } from "vitest";

const router = vi.hoisted(() => ({ route: "", kontext: { heute: "2026-12-16", rechtsform: "gmbh" } }));
vi.mock("@tanstack/react-router", () => ({
  getRouteApi: (route: string) => {
    router.route = route;
    return { useRouteContext: ({ select }: { select: (kontext: typeof router.kontext) => unknown }) => select(router.kontext) };
  },
}));

import { useHeute } from "./heute.ts";

describe("useHeute", () => {
  it("liest den Tag aus dem Kontext des App-Layouts, den der Server gesetzt hat", () => {
    expect(useHeute()).toBe("2026-12-16");
    expect(router.route).toBe("/_app");
  });
});
