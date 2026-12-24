import { createHash } from "node:crypto";
import { config } from "../config.js";
import { getRedis } from "../lib/redis.js";

const GIF_API_BASE = process.env.GIF_API_BASE ?? "https://api.klipy.com/v2";

export interface GifDto {
  id: string;
  title: string;
  url: string;
  previewUrl: string;
  width: number;
  height: number;
}

export interface GifSearchResult {
  results: GifDto[];
  next: string;
}

/** Cache TTLs in seconds */
const TTL = {
  trending: 60,
  search: 300,
  autocomplete: 600,
} as const;

function gifApiKey(): string {
  return config.gifApiKey;
}

function gifClientKey(): string {
  return config.gifClientKey;
}

/** Build API URL with default params */
function buildUrl(endpoint: string, params: Record<string, string>): string {
  const key = gifApiKey();
  if (!key) {
    throw new Error(
      "GIF_API_KEY is not configured. Get a free API key from https://klipy.com and set GIF_API_KEY in your .env file.",
    );
  }
  const url = new URL(`${GIF_API_BASE}/${endpoint}`);
  url.searchParams.set("key", key);
  url.searchParams.set("client_key", gifClientKey());
  url.searchParams.set("contentfilter", "medium");
  for (const [k, v] of Object.entries(params)) {
    if (v) url.searchParams.set(k, v);
  }
  return url.toString();
}

/** How long the GIF service gets to answer. */
const REQUEST_TIMEOUT_MS = 8_000;

/** Ask the GIF service. The error carries the status alone: neither what the
 *  service answered nor the URL, which holds the API key, belongs in a log. */
async function requestGifApi<T>(endpoint: string, params: Record<string, string>): Promise<T> {
  const res = await fetch(buildUrl(endpoint, params), { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`GIF API answered ${res.status}`);
  }
  return (await res.json()) as T;
}

/** The cache key of a request: the same short length whatever was typed, and
 *  different for any two requests that differ. */
function cacheKeyFor(kind: string, ...parts: Array<string | number | undefined>): string {
  return `gif:${kind}:${createHash("sha256").update(JSON.stringify(parts)).digest("hex")}`;
}

/** Transform Tenor/Klipy response objects into minimal DTOs */
function transformResults(results: TenorResult[]): GifDto[] {
  return results.map((r) => {
    const gif = r.media_formats?.gif;
    const tiny = r.media_formats?.tinygif;
    return {
      id: r.id,
      title: r.title || r.content_description || "",
      url: gif?.url ?? tiny?.url ?? "",
      previewUrl: tiny?.url ?? gif?.url ?? "",
      width: gif?.dims?.[0] ?? tiny?.dims?.[0] ?? 0,
      height: gif?.dims?.[1] ?? tiny?.dims?.[1] ?? 0,
    };
  });
}

/** Raw Tenor/Klipy API response types */
interface TenorMediaObject {
  url: string;
  dims: [number, number];
  size: number;
  duration: number;
}

interface TenorResult {
  id: string;
  title: string;
  content_description: string;
  media_formats: Record<string, TenorMediaObject>;
}

interface TenorSearchResponse {
  results: TenorResult[];
  next: string;
}

/** Fetch trending GIFs */
export async function getTrendingGifs(limit = 20, pos?: string): Promise<GifSearchResult> {
  const cacheKey = cacheKeyFor("trending", limit, pos);
  const redis = getRedis();
  const cached = await redis.get(cacheKey);
  if (cached) return JSON.parse(cached);

  const data = await requestGifApi<TenorSearchResponse>("featured", {
    limit: String(limit),
    ...(pos ? { pos } : {}),
  });
  const result: GifSearchResult = {
    results: transformResults(data.results ?? []),
    next: data.next || "",
  };

  await redis.setex(cacheKey, TTL.trending, JSON.stringify(result));
  return result;
}

/** Search GIFs by query */
export async function searchGifs(query: string, limit = 20, pos?: string): Promise<GifSearchResult> {
  const cacheKey = cacheKeyFor("search", query, limit, pos);
  const redis = getRedis();
  const cached = await redis.get(cacheKey);
  if (cached) return JSON.parse(cached);

  const data = await requestGifApi<TenorSearchResponse>("search", {
    q: query,
    limit: String(limit),
    ...(pos ? { pos } : {}),
  });
  const result: GifSearchResult = {
    results: transformResults(data.results ?? []),
    next: data.next || "",
  };

  await redis.setex(cacheKey, TTL.search, JSON.stringify(result));
  return result;
}

/** Get autocomplete suggestions */
export async function getAutocomplete(query: string): Promise<string[]> {
  const cacheKey = cacheKeyFor("ac", query);
  const redis = getRedis();
  const cached = await redis.get(cacheKey);
  if (cached) return JSON.parse(cached);

  const data = await requestGifApi<{ results?: string[] }>("autocomplete", { q: query });
  const suggestions = data.results ?? [];
  await redis.setex(cacheKey, TTL.autocomplete, JSON.stringify(suggestions));
  return suggestions;
}

/** Register a share event (API TOS requirement) */
export async function registerShare(id: string, searchTerm?: string): Promise<void> {
  try {
    const params: Record<string, string> = { id };
    if (searchTerm) params.q = searchTerm;
    await requestGifApi("registershare", params);
  } catch {
    // Best-effort, don't fail the request
  }
}
