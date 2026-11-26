// Copyright (C) 2026 dumbapplee
// Modified by lannahirave, 2026: the Market background search from worker/index.ts, in its own
// module so scripts/seed-market-kv.ts can run it under Node and write the same KV entries; moved
// to Steam's /market/actions search when /market/search/render/ was removed.
// SPDX-License-Identifier: AGPL-3.0-only

import { getSteamJson, longRetry, retrySteamRequest, steamHost, steamImageHost, type SteamRetryOptions } from './steam';

// One result of Steam's Market search action (GET /market/actions?q=Search), which replaced
// /market/search/render/ in November 2026 (that path now answers 404).
type SteamMarketResult = {
  strHash?: string;
  /** The lowest listing price as buyers see it, for example "$0.64". */
  strMinSellSubtotal?: string;
  asset_description?: {
    icon_url?: string;
    name?: string;
    market_name?: string;
    market_hash_name?: string;
    type?: string;
  };
};

type SteamMarketResponse = {
  data?: {
    total_count?: number;
    results?: SteamMarketResult[];
  };
};

export function marketCacheKey(query: string, start: number, count: number): string {
  return `market:${query.toLowerCase()}:${start}:${count}`;
}

export type MarketBackground = {
  id: string;
  name: string;
  game: string;
  price: string;
  imageUrl: string;
  steamUrl: string;
};

// Steam's item type is "<Game> Profile Background", with "Uncommon" or "Rare" before
// "Profile Background" for those rarities.
const backgroundTypeSuffix = /\s+(?:(?:uncommon|rare)\s+)?profile background$/i;

/** Steam's search action returns at most this many results per request. */
export const marketRequestLimit = 100;

/**
 * One request to Steam's Market search for profile backgrounds, in Steam's default order (stable
 * between requests). The text query matches background names, not game names.
 */
async function searchMarketPage(params: { query: string; start: number; count: number; appid?: number }, retry: SteamRetryOptions) {
  const filters: Record<string, string[]> = { item_class: ['item_class_3'] };
  if (params.appid !== undefined) filters.Game = [`app_${params.appid}`];
  const search: Record<string, unknown> = { appid: 753, filters, start: params.start, count: Math.min(params.count, marketRequestLimit) };
  if (params.query) search.strQuery = params.query;

  const url = new URL('/market/actions', `https://${steamHost}`);
  url.searchParams.set('q', 'Search');
  url.searchParams.set('qp', JSON.stringify([search]));

  // No User-Agent here: from a Worker, the Market answered 429 to every browser User-Agent
  // tried and 200 without one. Profile pages behave the other way round (see steam.ts).
  const response = await retrySteamRequest(() => getSteamJson<SteamMarketResponse>(url.href, {
    Accept: 'application/json',
    Referer: 'https://steamcommunity.com/market/',
    'x-valve-request-type': 'queryAction',
  }), retry);
  const data = response?.data;
  if (!data || !Array.isArray(data.results)) throw new Error('Steam returned an invalid background catalog.');
  return { items: toBackgrounds(data.results), resultCount: data.results.length, totalCount: data.total_count || 0 };
}

function toBackgrounds(results: SteamMarketResult[]): MarketBackground[] {
  return results.flatMap((result) => {
    const description = result.asset_description;
    const hashName = result.strHash || description?.market_hash_name;
    const iconUrl = description?.icon_url;
    if (!description?.type?.toLowerCase().includes('profile background') || !hashName || !iconUrl || !/^[\w-]+$/.test(iconUrl)) return [];

    return [{
      id: hashName,
      name: description.market_name || description.name || hashName,
      game: description.type.replace(backgroundTypeSuffix, ''),
      price: result.strMinSellSubtotal || '',
      imageUrl: `https://${steamImageHost}/economy/image/${iconUrl}`,
      steamUrl: new URL(`/market/listings/753/${encodeURIComponent(hashName)}`, `https://${steamHost}`).href,
    }];
  });
}

function unique(items: MarketBackground[]): MarketBackground[] {
  return [...new Map(items.map((item) => [item.id, item])).values()];
}

/** `count` backgrounds from `start`, in requests of up to marketRequestLimit (one for the picker). */
export async function loadMarketBackgrounds(query: string, start: number, count: number, retry: SteamRetryOptions = longRetry) {
  const pages = [];
  for (let offset = 0; offset < count; offset += marketRequestLimit) {
    pages.push(await searchMarketPage({ query, start: start + offset, count: Math.min(marketRequestLimit, count - offset) }, retry));
  }
  return { items: unique(pages.flatMap((page) => page.items)), totalCount: pages[0].totalCount, pageSize: count };
}

/** Every listed profile background of one game, usually one request. */
export async function loadGameBackgrounds(appid: number, retry: SteamRetryOptions = longRetry): Promise<MarketBackground[]> {
  const items: MarketBackground[] = [];
  for (let start = 0; ; start += marketRequestLimit) {
    const page = await searchMarketPage({ query: '', start, count: marketRequestLimit, appid }, retry);
    items.push(...page.items);
    if (page.resultCount === 0 || start + marketRequestLimit >= page.totalCount) break;
  }
  return unique(items);
}

/** One request of up to marketRequestLimit backgrounds from the full catalog, for scripts/market-index.ts. */
export async function loadBackgroundsChunk(start: number, retry: SteamRetryOptions = longRetry) {
  return searchMarketPage({ query: '', start, count: marketRequestLimit }, retry);
}

export type SteamAppFilters = { success?: boolean; facets?: Record<string, { tags?: Record<string, { localized_name?: string; matches?: string }> }> };

/** Every game with Market items for app 753, with Steam's item count for each. One request. */
export async function loadMarketGames(retry: SteamRetryOptions = longRetry): Promise<Map<number, { name: string; matches: number }>> {
  const data = await retrySteamRequest(() => getSteamJson<SteamAppFilters>(`https://${steamHost}/market/appfilters/753`), retry);
  const tags = data.facets?.['753_Game']?.tags;
  if (!data.success || !tags) throw new Error('Steam returned an invalid Market game list.');
  const games = new Map<number, { name: string; matches: number }>();
  for (const [tag, info] of Object.entries(tags)) {
    const appid = Number(tag.replace(/^app_/, ''));
    if (!Number.isInteger(appid) || appid <= 0) continue;
    games.set(appid, { name: info.localized_name || String(appid), matches: Number((info.matches || '0').replace(/,/g, '')) || 0 });
  }
  return games;
}
