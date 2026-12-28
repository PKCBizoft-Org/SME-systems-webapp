import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

type GeocodeResult = {
  latitude: number;
  longitude: number;
  formattedAddress: string;
  placeId: number | null;
  locationType: string | null;
};

type NominatimResult = {
  lat?: string;
  lon?: string;
  display_name?: string;
  place_id?: number;
  type?: string;
};

type CacheEntry = {
  expiresAt: number;
  value: GeocodeResult;
};

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

// Keep a small in-memory cache so the same service area
// does not repeatedly hit the public Nominatim service.
const globalCache = globalThis as typeof globalThis & {
  __pkcGeocodeCache?: Map<string, CacheEntry>;
  __pkcGeocodeQueue?: Promise<void>;
  __pkcLastGeocodeAt?: number;
};

const cache =
  globalCache.__pkcGeocodeCache ??
  (globalCache.__pkcGeocodeCache = new Map<string, CacheEntry>());

const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Nominatim's public service should not be hammered with
 * multiple simultaneous requests.
 *
 * This keeps requests at roughly one per second.
 */
async function queueNominatim<T>(
  job: () => Promise<T>,
): Promise<T> {
  const previous =
    globalCache.__pkcGeocodeQueue ?? Promise.resolve();

  let release!: () => void;

  globalCache.__pkcGeocodeQueue = new Promise<void>(
    (resolve) => {
      release = resolve;
    },
  );

  await previous;

  try {
    const now = Date.now();
    const last =
      globalCache.__pkcLastGeocodeAt ?? 0;

    const remaining =
      1100 - (now - last);

    if (remaining > 0) {
      await wait(remaining);
    }

    globalCache.__pkcLastGeocodeAt =
      Date.now();

    return await job();
  } finally {
    release();
  }
}

/**
 * Normalize common Philippine abbreviations used
 * in the customer's Service Area field.
 *
 * Examples:
 *   DdO -> Davao de Oro
 *   DDO -> Davao de Oro
 *   Ddo -> Davao de Oro
 */
function expandPhilippineLocation(query: string): string {
  return query
    .replace(
      /\bDdO\b/gi,
      "Davao de Oro",
    )
    .replace(
      /\bD\.?D\.?O\.?\b/gi,
      "Davao de Oro",
    )
    .replace(
      /\bDavao del Oro\b/gi,
      "Davao de Oro",
    )
    .replace(
      /\s+/g,
      " ",
    )
    .trim();
}

/**
 * Avoid adding Philippines twice.
 */
function withPhilippines(query: string): string {
  if (/,\s*philippines\s*$/i.test(query)) {
    return query;
  }

  return `${query}, Philippines`;
}

/**
 * Perform one Nominatim search.
 */
type Box = { minLat: number; maxLat: number; minLon: number; maxLon: number };

// About 50 km around the middle of the business's own customers.
const COVERAGE_PAD_DEG = 0.45;

/**
 * Where this business works: the median of its customers' saved pins, padded.
 * Read with the caller's own session, so it only sees its own business (RLS).
 * Null when the business has no pinned customers yet (search the whole country).
 */
async function coverageBox(
  supabaseUrl: string,
  anonKey: string,
  token: string,
): Promise<Box | null> {
  const db = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data } = await db
    .from("clients")
    .select("latitude, longitude")
    .not("latitude", "is", null)
    .not("longitude", "is", null)
    .limit(1000);
  const pins = (data ?? [])
    .map((r) => ({ lat: Number(r.latitude), lon: Number(r.longitude) }))
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon) && p.lat !== 0 && p.lon !== 0);
  if (pins.length < 3) return null;
  const median = (xs: number[]) => {
    const v = [...xs].sort((a, b) => a - b);
    return v[Math.floor(v.length / 2)];
  };
  const lat = median(pins.map((p) => p.lat));
  const lon = median(pins.map((p) => p.lon));
  return {
    minLat: lat - COVERAGE_PAD_DEG,
    maxLat: lat + COVERAGE_PAD_DEG,
    minLon: lon - COVERAGE_PAD_DEG,
    maxLon: lon + COVERAGE_PAD_DEG,
  };
}

async function searchNominatim(
  query: string,
  box: Box | null,
): Promise<GeocodeResult | null> {
  const params = new URLSearchParams({
    q: withPhilippines(query),
    format: "jsonv2",
    addressdetails: "1",
    limit: "5",
    countrycodes: "ph",
    "accept-language": "en",
  });
  if (box) {
    // Only places inside the business's coverage: a bare "Purok 12" must not land in Baguio.
    params.set("viewbox", `${box.minLon},${box.maxLat},${box.maxLon},${box.minLat}`);
    params.set("bounded", "1");
  }

  const response = await fetch(
    `https://nominatim.openstreetmap.org/search?${params.toString()}`,
    {
      method: "GET",
      headers: {
        Accept: "application/json",

        /*
         * Identify the application to Nominatim.
         */
        "User-Agent":
          "PKC-BIZOFT-Customer-Operations/1.0 (OpenStreetMap geocoding)",
      },

      /*
       * We already maintain our own cache above.
       */
      cache: "no-store",
    },
  );

  if (!response.ok) {
    throw new Error(
      `Nominatim returned HTTP ${response.status}.`,
    );
  }

  const results =
    (await response.json()) as NominatimResult[];

  if (
    !Array.isArray(results) ||
    results.length === 0
  ) {
    return null;
  }

  const result = results.find(
    (item) => {
      if (!item.lat || !item.lon) {
        return false;
      }

      const latitude = Number(item.lat);
      const longitude = Number(item.lon);

      return (
        Number.isFinite(latitude) &&
        Number.isFinite(longitude)
      );
    },
  );

  if (!result?.lat || !result?.lon) {
    return null;
  }

  const latitude = Number(result.lat);
  const longitude = Number(result.lon);

  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude)
  ) {
    return null;
  }

  return {
    latitude,
    longitude,
    formattedAddress:
      result.display_name || query,
    placeId:
      result.place_id ?? null,
    locationType:
      result.type || null,
  };
}

export async function GET(
  request: NextRequest,
) {
  /*
   * This route spends a shared, rate-limited Nominatim quota, so it is
   * limited to signed-in users. Without this, anyone on the internet
   * could drain the quota or get the server IP blocked.
   */
  const authorization = request.headers.get("authorization");

  if (!authorization?.startsWith("Bearer ")) {
    return NextResponse.json(
      { error: "Authentication is required." },
      { status: 401 },
    );
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseAnonKey) {
    return NextResponse.json(
      { error: "Supabase server configuration is missing." },
      { status: 500 },
    );
  }

  const { data: userData, error: userError } = await createClient(
    supabaseUrl,
    supabaseAnonKey,
    { auth: { persistSession: false, autoRefreshToken: false } },
  ).auth.getUser(authorization.slice(7).trim());

  if (userError || !userData.user) {
    return NextResponse.json(
      { error: "Your session is invalid or expired." },
      { status: 401 },
    );
  }

  let query =
    request.nextUrl.searchParams
      .get("q")
      ?.trim();

  if (!query) {
    return NextResponse.json(
      {
        error:
          "Please provide a location to search for.",
      },
      { status: 400 },
    );
  }

  /*
   * Normalize the query for caching.
   */
  /*
   * A purok is too small for the map, and nearly every barangay has a "Purok 12":
   * search the barangay / town after it, or ask for them.
   */
  const PUROK = /^\s*(purok\b[^,]*|prk\.?\s*\d[^,]*|p-?\s*\d+[^,]*)$/i;
  const firstPart = query.split(",")[0] ?? "";
  if (PUROK.test(firstPart)) {
    const rest = query.split(",").slice(1).join(",").trim();
    if (!rest) {
      return NextResponse.json(
        {
          error:
            `"${query}" is only a purok. Type the barangay and town in Service area, e.g. "Poblacion, Mabini", ` +
            `and keep the purok in the customer's address.`,
        },
        { status: 400 },
      );
    }
    query = rest;
  }

  const box = await coverageBox(supabaseUrl, supabaseAnonKey, authorization.slice(7).trim()).catch(() => null);

  const normalizedQuery =
    query
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim() +
    (box ? `@${box.minLat.toFixed(1)},${box.minLon.toFixed(1)}` : "");

  const cached =
    cache.get(normalizedQuery);

  if (
    cached &&
    cached.expiresAt > Date.now()
  ) {
    return NextResponse.json(
      cached.value,
    );
  }

  /*
   * Create progressively better search queries.
   *
   * For example:
   *
   * Tagnanan, Mabini, DdO
   *
   * becomes:
   *
   * 1. Tagnanan, Mabini, DdO
   * 2. Tagnanan, Mabini, Davao de Oro
   * 3. Tagnanan, Mabini
   * 4. Tagnanan, Davao de Oro
   */
  const expanded =
    expandPhilippineLocation(query);

  const queries: string[] = [];

  const addQuery = (value: string) => {
    const clean =
      value
        .replace(/\s+/g, " ")
        .replace(/,\s*,/g, ",")
        .trim()
        .replace(/^,\s*|\s*,$/g, "");

    if (
      clean &&
      !queries.some(
        (existing) =>
          existing.toLowerCase() ===
          clean.toLowerCase(),
      )
    ) {
      queries.push(clean);
    }
  };

  /*
   * First try the original database value.
   */
  addQuery(query);

  /*
   * Then try the expanded Davao de Oro version.
   */
  if (
    expanded.toLowerCase() !==
    query.toLowerCase()
  ) {
    addQuery(expanded);
  }

  /*
   * Split the location into components.
   *
   * Example:
   * Tagnanan, Mabini, Davao de Oro
   */
  const parts = expanded
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

  if (parts.length >= 3) {
    /*
     * Barangay + municipality
     */
    addQuery(
      `${parts[0]}, ${parts[1]}`,
    );

    /*
     * Barangay + province
     */
    addQuery(
      `${parts[0]}, ${parts[2]}`,
    );
  }

  /*
   * Execute the searches through the rate-limited queue.
   */
  try {
    const result =
      await queueNominatim(
        async () => {
          for (
            const searchQuery of queries
          ) {
            try {
              const result =
                await searchNominatim(
                  searchQuery,
                  box,
                );

              if (result) {
                return result;
              }
            } catch (error) {
              console.error(
                `Nominatim search failed for "${searchQuery}":`,
                error,
              );

              /*
               * If one query fails, continue to the
               * next fallback query.
               */
            }
          }

          return null;
        },
      );

    if (!result) {
      return NextResponse.json(
        {
          error:
            box
              ? `"${query}" was not found in your coverage area. Type the barangay and town, e.g. "Poblacion, Mabini". ` +
                `A purok alone is too small for the map; put it in the customer's address instead.`
              : `No matching location was found for "${query}". ` +
                `Try adding a barangay, municipality, city, or province.`,
        },
        { status: 404 },
      );
    }

    /*
     * Cache successful results for 24 hours.
     */
    cache.set(
      normalizedQuery,
      {
        expiresAt:
          Date.now() +
          CACHE_TTL_MS,
        value: result,
      },
    );

    return NextResponse.json(
      result,
    );
  } catch (error) {
    console.error(
      "OpenStreetMap geocoding error:",
      error,
    );

    return NextResponse.json(
      {
        error:
          "Unable to contact OpenStreetMap. Please try again.",
      },
      { status: 502 },
    );
  }
}
//MAP clients[id] HAHAHHAHAA important for geocoding service area