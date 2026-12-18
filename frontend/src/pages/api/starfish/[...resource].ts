import type { APIRoute } from "astro";
import { apiRequest, ApiError, json, routes } from "../../../lib/starfish-api";
import { queryStarfishApi } from "../../../lib/starfish-api-queries";

export const prerender = false;

export const GET: APIRoute = async ({ params, url }) => {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  });
  if (!params.resource) {
    return new Response(json({ resources: [...routes, "analytics"], networks: ["beta", "alpha"] }), {
      headers,
    });
  }
  try {
    const query = apiRequest(params.resource, url.searchParams);
    const result = await queryStarfishApi(query);
    const status = query.resource === "health" && !result.index.healthy ? 503 : 200;
    return new Response(json(result), { headers, status });
  } catch (error) {
    const problem = error instanceof ApiError ? error : new ApiError("Starfish index unavailable", 503);
    return new Response(json({ error: problem.message }), { status: problem.status, headers });
  }
};
