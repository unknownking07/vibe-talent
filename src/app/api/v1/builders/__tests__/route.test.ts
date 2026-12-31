// @vitest-environment node
import { createClient } from "@supabase/supabase-js";
import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { GET } from "../route";

const server = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase/server", () => ({ createServerSupabaseClient: server }));
vi.mock("@/lib/rate-limit", () => ({
  buildersLimiter: {},
  checkRateLimit: async () => ({ success: true }),
  getIP: () => "127.0.0.1",
}));

type TestProject = {
  user_id: string;
  tech_stack: (string | null)[] | null;
  verified: boolean;
  flagged?: boolean;
  is_private?: boolean;
};

function fixture(extra: TestProject[] = [], cap = 1000, options: {
  failNext?: boolean;
  unknownCount?: boolean;
  nullScore?: boolean;
} = {}) {
  const users = Array.from({ length: 101 }, (_, i) => ({
    id: `u${i}`, username: `builder${i}`, vibe_score: options.nullScore && i === 0 ? null : 200 - i, streak: 101 - i,
  }));
  const projects = [
    { user_id: "u0", tech_stack: ["Vue"], verified: true },
    { user_id: "u0", tech_stack: ["React"], verified: true, is_private: true },
    { user_id: "u0", tech_stack: ["React"], verified: true, flagged: true },
    { user_id: "u100", tech_stack: ["React Native"], verified: false },
    { user_id: "u100", tech_stack: ["TypeScript"], verified: true },
    ...extra,
  ].map((p, i) => ({ ...p, id: `p${String(i).padStart(5, "0")}` }));
  const fetcher = vi.fn(async (input: RequestInfo | URL) => {
    const { pathname, searchParams: params } = new URL(String(input));
    const offset = Number(params.get("offset"));
    const limit = Math.min(Number(params.get("limit") ?? 1000), cap);
    const cursor = params.get("id")?.startsWith("gt.") ? params.get("id")!.slice(3) : "";
    const page = (rows: unknown[]) => Response.json(rows.slice(offset, offset + limit), {
      headers: { "content-range": `${offset}-${offset + limit - 1}/${options.unknownCount ? "*" : rows.length}` },
    });
    if (pathname.endsWith("/users")) {
      if (options.failNext && (cursor || offset)) return Response.json({ message: "unavailable" }, { status: 400 });
      const ids = params.get("id")?.startsWith("in.") ? params.get("id")!.slice(4, -1).split(",") : null;
      const candidates = users.filter(u => {
        if (u.id <= cursor || (ids && !ids.includes(u.id))) return false;
        const hasProof = projects.some(p => p.user_id === u.id && !p.flagged && !p.is_private &&
          (params.get("proof.verified") !== "eq.true" || p.verified));
        if (params.get("proof") === "is.null") return !hasProof;
        return !params.get("select")?.includes("!inner()") || hasProof;
      });
      if (params.get("order") === "id.asc") candidates.sort((a, b) => a.id.localeCompare(b.id));
      return page(candidates);
    }
    const ids = params.get("user_id")?.slice(4, -1).split(",");
    const visible = projects.filter(p =>
      p.id > cursor && (!ids || ids.includes(p.user_id)) &&
      !(params.get("is_private") === "eq.false" && p.is_private) &&
      !(params.get("flagged") === "eq.false" && p.flagged) &&
      !(params.get("verified") === "eq.true" && !p.verified)
    );
    return page(visible);
  });
  server.mockReturnValue(createClient("https://example.supabase.co", "test-key", { global: { fetch: fetcher } }));
  return fetcher;
}

async function search(query: string) {
  const response = await GET(new NextRequest(`https://example.com/api/v1/builders?${query}`));
  expect(response.status).toBe(200);
  return response.json();
}

describe("public builder search", () => {
  it("ignores null stack elements without dropping the builder or failing the search", async () => {
    fixture([
      { user_id: "u0", tech_stack: [null, "React"], verified: false },
      { user_id: "u1", tech_stack: [null], verified: false },
      { user_id: "u2", tech_stack: null, verified: false },
    ]);
    expect(await search("skills=react&limit=1")).toMatchObject({
      total: 1, builders: [{ username: "builder0", projects_count: 2, tech_stack: ["Vue", "React"] }],
    });
  });

  it("applies the limit after matching skills across candidate pages", async () => {
    fixture([], 1);
    expect(await search("skills=rust,%20rEaCt&limit=1")).toMatchObject({
      total: 1, builders: [{ username: "builder100", tech_stack: ["React Native", "TypeScript"] }],
    });
  });

  it("continues past a partial page when the server reports an unknown total", async () => {
    fixture([], 1, { unknownCount: true });
    expect(await search("skills=react&limit=1")).toMatchObject({
      total: 1, builders: [{ username: "builder100" }],
    });
  });

  it("keeps the database's descending null order when filtering by skill", async () => {
    fixture([], 1, { nullScore: true });
    expect(await search("skills=vue,react&limit=1")).toMatchObject({
      total: 1, builders: [{ username: "builder0", vibe_score: null }],
    });
  });

  it("ranks all eligible builders by visible projects, not just the highest scores", async () => {
    fixture([], 1);
    expect(await search("sort=projects&limit=1")).toMatchObject({
      total: 1, builders: [{ username: "builder100", projects_count: 2, verified_projects_count: 1 }],
    });
  });

  it("counts all visible work when a verified builder matches on another project", async () => {
    const fetcher = fixture([{ user_id: "u1", tech_stack: ["React"], verified: false }]);
    expect(await search("skills=react&verified_only=true&limit=1")).toMatchObject({
      total: 1, builders: [{ username: "builder100", projects_count: 2 }],
    });
    const params = new URL(String(fetcher.mock.calls[0][0])).searchParams;
    expect(params.get("select")).toContain("proof:projects!projects_user_id_fkey!inner()");
    expect(params.get("proof.verified")).toBe("eq.true");
    expect(params.get("proof.is_private")).toBe("eq.false");
    expect(params.get("proof.flagged")).toBe("eq.false");
  });

  it("retains the higher score when a later page ties on project count", async () => {
    fixture([{ user_id: "u0", tech_stack: [], verified: false }], 1);
    expect(await search("sort=projects&limit=1")).toMatchObject({
      total: 1, builders: [{ username: "builder0", projects_count: 2 }],
    });
  });

  it("fails instead of returning a partial ranking when a later page fails", async () => {
    fixture([], 1, { failNext: true });
    const response = await GET(new NextRequest("https://example.com/api/v1/builders?sort=projects&limit=1"));
    expect(response.status).toBe(500);
    expect(await response.json()).not.toHaveProperty("builders");
  });

  it("includes skills after a server-capped project page", async () => {
    const fetcher = fixture([
      ...Array.from({ length: 999 }, () => ({ user_id: "u0", tech_stack: ["Vue"], verified: false })),
      { user_id: "u0", tech_stack: ["Go"], verified: false },
    ], 500);
    expect(await search("skills=go&limit=1")).toMatchObject({
      total: 1, builders: [{ username: "builder0", projects_count: 1001, tech_stack: ["Vue", "Go"] }],
    });
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("fills the project ranking with zero-project builders only after visible work", async () => {
    fixture();
    const { builders } = await search("sort=projects&limit=3");
    expect(builders.map((b: { username: string }) => b.username)).toEqual(["builder100", "builder0", "builder1"]);
  });

  it("keeps plain lookups bounded and includes builders without projects", async () => {
    const fetcher = fixture();
    expect(await search("limit=2")).toMatchObject({
      total: 2, builders: [{ username: "builder0", projects_count: 1 }, { username: "builder1", projects_count: 0 }],
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(new URL(String(fetcher.mock.calls[0][0])).searchParams.get("limit")).toBe("2");
  });
});
