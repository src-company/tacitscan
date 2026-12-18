import type { APIRoute } from "astro";
import { ranges, period } from "../../../lib/starfish-analytics";
import { analytics } from "../../../lib/starfish-analytics-queries";
export const GET: APIRoute = async ({ url }) => {
  const network = url.searchParams.get("network") ?? "beta";
  const range = url.searchParams.get("range") ?? "7d";
  if ((network !== "beta" && network !== "alpha") || !Object.hasOwn(ranges, range))
    return Response.json(
      { error: "Use network beta or alpha and range 24h, 7d, 30d, 90d or all." },
      { status: 400 },
    );
  const data = await analytics(network, period(range)).catch(() => null);
  if (!data)
    return Response.json(
      { error: "Starfish analytics unavailable or still indexing." },
      { status: 503, headers: { "Retry-After": "30", "Cache-Control": "no-store" } },
    );
  return Response.json(
    {
      units: {
        amounts: "1e-8 token",
        timestamps: "Unix seconds",
        durations: "seconds",
        feeWei: "1e-18 ETH per wei, covered landing transactions only",
        net: "deposited minus user exits",
        usd: "estimated USD",
      },
      ...data,
    },
    { headers: { "Cache-Control": "public, max-age=30" } },
  );
};
