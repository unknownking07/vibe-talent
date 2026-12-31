import { NextRequest, NextResponse } from "next/server";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { buildersLimiter, checkRateLimit, getIP } from "@/lib/rate-limit";
import { getSiteUrl } from "@/lib/seo";
import type { Project, User } from "@/lib/types/database";

type Candidate = Pick<User, "id" | "username" | "bio" | "avatar_url" | "vibe_score" | "streak" | "longest_streak" | "badge_level">;
type Builder = Omit<Candidate, "id"> & {
  profile_url: string;
  projects_count: number;
  verified_projects_count: number;
  tech_stack: string[];
};

const CANDIDATE_PAGE_SIZE = 100;
const PROJECT_PAGE_SIZE = 1000;
const USER_FIELDS = "id, username, bio, avatar_url, vibe_score, streak, longest_streak, badge_level";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "X-RateLimit-Limit": "100",
  "X-RateLimit-Window": "60",
  "Cache-Control": "public, max-age=60",
};

type ProjectStats = { count: number; verified: number; tech: Set<string> };

function descendingNullsFirst(a: number | null, b: number | null) {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return b - a;
}

async function loadProjectStats(
  supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>,
  ids: string[],
) {
  const stats = new Map<string, ProjectStats>();
  let cursor: string | undefined;
  let total: number | null = null;
  let read = 0;
  while (ids.length) {
    let query = supabase.from("projects")
      .select("id, user_id, tech_stack, verified", cursor ? {} : { count: "exact" })
      .in("user_id", ids)
      .eq("flagged", false)
      .eq("is_private", false);
    if (cursor) query = query.gt("id", cursor);
    const { data: projects, count, error } = await query
      .order("id")
      .limit(PROJECT_PAGE_SIZE)
      .overrideTypes<Pick<Project, "id" | "user_id" | "tech_stack" | "verified">[], { merge: false }>();
    if (error) return { error, stats };
    total ??= count;
    for (const project of projects) {
      const row = stats.get(project.user_id) ?? { count: 0, verified: 0, tech: new Set<string>() };
      row.count++;
      if (project.verified) row.verified++;
      for (const tech of project.tech_stack ?? []) {
        if (typeof tech === "string") row.tech.add(tech);
      }
      stats.set(project.user_id, row);
    }
    read += projects.length;
    if (!projects.length || (total !== null && read >= total)) break;
    cursor = projects[projects.length - 1].id;
  }
  return { stats, error: null };
}

export async function GET(req: NextRequest) {
  const { success } = await checkRateLimit(buildersLimiter, getIP(req));
  if (!success) {
    return NextResponse.json({ error: "Rate limited", builders: [] }, { status: 429, headers: corsHeaders });
  }

  try {
    const { searchParams } = new URL(req.url);
    const skills = searchParams.get("skills");
    const minStreak = searchParams.get("min_streak");
    const minVibeScore = searchParams.get("min_vibe_score");
    const verifiedOnly = searchParams.get("verified_only") === "true";
    const sort = searchParams.get("sort") || "vibe_score";
    const limitParam = Math.min(
      Math.max(parseInt(searchParams.get("limit") || "20", 10) || 20, 1),
      100
    );

    const supabase = await createServerSupabaseClient();

    const skillList = (skills ?? "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
    const byProjects = sort === "projects";
    const scan = byProjects || skillList.length > 0;
    const sortColumn = sort === "streak" ? "streak" : "vibe_score";
    const siteUrl = getSiteUrl();
    let selected = new Map<string, Builder>();

    let after: string | undefined;
    let candidateCount: number | null = null;
    let scanned = 0;
    let offset = 0;
    let fillEmpty = false;
    while (true) {
      const scanProjects = scan && !fillEmpty;
      const pageSize = scanProjects ? CANDIDATE_PAGE_SIZE : limitParam - selected.size;
      const relation = fillEmpty ? "projects!projects_user_id_fkey()" : "projects!projects_user_id_fkey!inner()";
      let query = supabase.from("users")
        .select(scan || verifiedOnly ? `${USER_FIELDS}, proof:${relation}` : USER_FIELDS,
          scanProjects && after ? {} : { count: "exact" })
        .not("username", "is", null);
      if (minStreak) query = query.gte("streak", parseInt(minStreak, 10) || 0);
      if (minVibeScore) query = query.gte("vibe_score", parseInt(minVibeScore, 10) || 0);
      if (scan || verifiedOnly) {
        query = query.eq("proof.flagged", false).eq("proof.is_private", false);
        if (verifiedOnly) query = query.eq("proof.verified", true);
        if (fillEmpty) query = query.is("proof", null);
      }
      if (scanProjects) {
        if (after) query = query.gt("id", after);
      } else {
        query = query.order(sortColumn, { ascending: false });
      }

      const { data: users, count, error } = await query
        .order("id")
        .range(offset, offset + pageSize - 1)
        .overrideTypes<Candidate[], { merge: false }>();
      if (error) {
        console.error("Failed to fetch builders:", error);
        return NextResponse.json({ error: "Failed to fetch builders" }, { status: 500, headers: corsHeaders });
      }

      const { stats, error: projectsError } = await loadProjectStats(
        supabase, fillEmpty ? [] : users.map(user => user.id),
      );
      if (projectsError) {
        console.error("Failed to fetch projects:", projectsError);
        return NextResponse.json({ error: "Failed to fetch projects" }, { status: 500, headers: corsHeaders });
      }

      for (const user of users) {
        if (selected.has(user.id)) continue;
        const row = stats.get(user.id);
        if (verifiedOnly && !row?.verified) continue;
        const tech_stack = Array.from(row?.tech ?? []);
        if (skillList.length && !tech_stack.some(tech => {
          const name = tech.toLowerCase();
          return skillList.some(skill => name.includes(skill));
        })) continue;
        selected.set(user.id, {
          username: user.username,
          profile_url: `${siteUrl}/profile/${user.username}`,
          bio: user.bio,
          avatar_url: user.avatar_url,
          vibe_score: user.vibe_score,
          streak: user.streak,
          longest_streak: user.longest_streak,
          badge_level: user.badge_level,
          projects_count: row?.count ?? 0,
          verified_projects_count: row?.verified ?? 0,
          tech_stack,
        });
      }

      if (scanProjects) {
        const ranked = [...selected].sort(([, a], [, b]) =>
          (byProjects ? b.projects_count - a.projects_count : 0) || descendingNullsFirst(a[sortColumn], b[sortColumn])
        );
        selected = new Map(ranked.slice(0, limitParam));
        candidateCount ??= Number.isFinite(count) ? count : null;
        scanned += users.length;
        if (users.length && (candidateCount === null || scanned < candidateCount)) {
          after = users[users.length - 1].id;
          continue;
        }
        if (byProjects && !verifiedOnly && !skillList.length && selected.size < limitParam) {
          fillEmpty = true;
          continue;
        }
        break;
      }
      offset += users.length;
      if (!users.length || selected.size === limitParam || (count !== null && offset >= count)) break;
    }

    const builders = Array.from(selected.values());
    return NextResponse.json(
      { builders, total: builders.length },
      { headers: corsHeaders }
    );
  } catch (err) {
    console.error("API error:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500, headers: corsHeaders }
    );
  }
}
