import { VectorTile, type VectorTileFeature } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { PMTiles } from "pmtiles";
import {
  GSI_OPTIMAL_BVMAP_PMTILES,
  type Bbox,
  type FetchLayerFeaturesOptions,
  type FetchLayerFeaturesResult,
  type FetchLayerGeoFeaturesOptions,
  type FetchLayerGeoFeaturesResult,
  type GeoFeature,
  type LineFeature,
  type TileCoord,
} from "./types.js";
import { bboxToTileCoords } from "./tile-grid.js";
import {
  clipGeoFeatureToBbox,
  clipLineFeatureToBbox,
  decodeLayerFeature,
  decodeLayerGeoFeature,
  dedupeGeoFeatures,
  dedupeLineFeatures,
} from "./tile-feature-processing.js";
export {
  bboxToTileCoords,
  fetchCoverBbox,
  lonLatToTile,
  tileToBbox,
} from "./tile-grid.js";
export {
  clipGeoFeatureToBbox,
  clipGeoFeaturesToBbox,
  clipLineFeatureToBbox,
  clipLineFeaturesToBbox,
  decodeLayerFeature,
  decodeLayerGeoFeature,
  dedupeGeoFeatures,
  dedupeLineFeatures,
} from "./tile-feature-processing.js";

const pmtilesCache = new Map<string, PMTiles>();

/** デコード済みタイル地物の LRU 風キャッシュ（パン時の再デコード回避） */
const DECODED_TILE_CACHE_MAX = 96;
const decodedTileCache = new Map<string, Record<string, LineFeature[]>>();
const decodedGeoTileCache = new Map<string, Record<string, GeoFeature[]>>();
const rawTileCache = new Map<string, Uint8Array | null>();
const rawTileInflight = new Map<string, Promise<Uint8Array | null>>();

type PmtilesResolver = NonNullable<
  FetchLayerFeaturesOptions["pmtilesResolver"]
>;

function getPmtiles(url: string): PMTiles {
  let instance = pmtilesCache.get(url);
  if (!instance) {
    instance = new PMTiles(url);
    pmtilesCache.set(url, instance);
  }
  return instance;
}

function resolvePmtiles(
  pmtilesUrl: string,
  pmtilesResolver?: PmtilesResolver
): PMTiles {
  return pmtilesResolver ? pmtilesResolver(pmtilesUrl) : getPmtiles(pmtilesUrl);
}

function rawTileCacheKey(pmtilesUrl: string, tile: TileCoord): string {
  return `${pmtilesUrl}|${tile.z}/${tile.x}/${tile.y}`;
}

function toUint8Array(data: ArrayBuffer | Uint8Array): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

function rememberLru<T>(cache: Map<string, T>, key: string, value: T): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > DECODED_TILE_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest == null) break;
    cache.delete(oldest);
  }
}

async function loadTileBytes(
  pmtiles: PMTiles,
  pmtilesUrl: string,
  tile: TileCoord
): Promise<Uint8Array | null> {
  const key = rawTileCacheKey(pmtilesUrl, tile);
  if (rawTileCache.has(key)) {
    const cached = rawTileCache.get(key) ?? null;
    rememberLru(rawTileCache, key, cached);
    return cached;
  }

  const inflight = rawTileInflight.get(key);
  if (inflight) return inflight;

  const pending = Promise.resolve().then(async () => {
    try {
      const response = await pmtiles.getZxy(tile.z, tile.x, tile.y);
      const bytes = response?.data ? toUint8Array(response.data) : null;
      rememberLru(rawTileCache, key, bytes);
      return bytes;
    } finally {
      rawTileInflight.delete(key);
    }
  });
  rawTileInflight.set(key, pending);
  return pending;
}

function decodedTileCacheKey(
  pmtilesUrl: string,
  tile: TileCoord,
  layerNames: string[]
): string {
  return `${pmtilesUrl}|${tile.z}/${tile.x}/${tile.y}|${layerNames.join(",")}`;
}

function decodedGeoTileCacheKey(
  pmtilesUrl: string,
  tile: TileCoord,
  layerNames: string[]
): string {
  return `${pmtilesUrl}|geo|${tile.z}/${tile.x}/${tile.y}|${layerNames.join(",")}`;
}

async function fetchDecodedTileLayers<T>(
  cache: Map<string, Record<string, T[]>>,
  cacheKey: string,
  pmtiles: PMTiles,
  pmtilesUrl: string,
  tile: TileCoord,
  layerNames: string[],
  decode: (
    feature: VectorTileFeature,
    tile: TileCoord,
    layerName: string
  ) => T[]
): Promise<Record<string, T[]>> {
  const cached = cache.get(cacheKey);
  if (cached) {
    rememberLru(cache, cacheKey, cached);
    return cached;
  }

  const result: Record<string, T[]> = Object.fromEntries(
    layerNames.map((name) => [name, []])
  );

  const bytes = await loadTileBytes(pmtiles, pmtilesUrl, tile);
  if (bytes) {
    const vectorTile = new VectorTile(new PbfReader(bytes));
    for (const layerName of layerNames) {
      const layer = vectorTile.layers[layerName];
      if (!layer) continue;
      const decoded = result[layerName];
      if (!decoded) continue;
      for (let i = 0; i < layer.length; i++) {
        decoded.push(...decode(layer.feature(i), tile, layerName));
      }
    }
  }

  rememberLru(cache, cacheKey, result);
  return result;
}

async function fetchMergedTiles<T>(options: {
  bbox: Bbox;
  zoom: number;
  layers: string[];
  pmtilesUrl: string;
  pmtilesResolver?: PmtilesResolver;
  clipBbox: Bbox;
  loadTile: (
    pmtiles: PMTiles,
    pmtilesUrl: string,
    tile: TileCoord,
    layers: string[]
  ) => Promise<Record<string, T[]>>;
  clipFeature: (feature: T, bbox: Bbox) => T[];
  dedupe: (features: T[]) => T[];
}): Promise<{ layers: Record<string, T[]>; processedTiles: string[] }> {
  const pmtiles = resolvePmtiles(options.pmtilesUrl, options.pmtilesResolver);
  const tiles = bboxToTileCoords(options.bbox, options.zoom);
  const merged: Record<string, T[]> = Object.fromEntries(
    options.layers.map((name) => [name, []])
  );
  const processedTiles: string[] = [];

  const tileResults = await Promise.all(
    tiles.map(async (tile) => ({
      tile,
      tileLayers: await options.loadTile(
        pmtiles,
        options.pmtilesUrl,
        tile,
        options.layers
      ),
    }))
  );

  for (const { tile, tileLayers } of tileResults) {
    processedTiles.push(`${tile.z}/${tile.x}/${tile.y}`);
    for (const layerName of options.layers) {
      const bucket = merged[layerName];
      if (!bucket) continue;
      for (const feature of tileLayers[layerName] ?? []) {
        bucket.push(...options.clipFeature(feature, options.clipBbox));
      }
    }
  }

  for (const layerName of options.layers) {
    merged[layerName] = options.dedupe(merged[layerName] ?? []);
  }

  return { layers: merged, processedTiles };
}

export async function fetchLayerFeatures(
  options: FetchLayerFeaturesOptions
): Promise<FetchLayerFeaturesResult> {
  const {
    bbox,
    zoom,
    layers,
    pmtilesUrl = GSI_OPTIMAL_BVMAP_PMTILES,
    pmtilesResolver,
  } = options;

  return fetchMergedTiles({
    bbox,
    zoom,
    layers,
    pmtilesUrl,
    pmtilesResolver,
    clipBbox: bbox,
    loadTile: (pmtiles, url, tile, layerNames) =>
      fetchDecodedTileLayers(
        decodedTileCache,
        decodedTileCacheKey(url, tile, layerNames),
        pmtiles,
        url,
        tile,
        layerNames,
        (feature, tileCoord) => decodeLayerFeature(feature, tileCoord)
      ),
    clipFeature: clipLineFeatureToBbox,
    dedupe: dedupeLineFeatures,
  });
}

export async function fetchLayerGeoFeatures(
  options: FetchLayerGeoFeaturesOptions
): Promise<FetchLayerGeoFeaturesResult> {
  const {
    bbox,
    zoom,
    layers,
    pmtilesUrl = GSI_OPTIMAL_BVMAP_PMTILES,
    pmtilesResolver,
    clipToBbox,
  } = options;

  return fetchMergedTiles({
    bbox,
    zoom,
    layers,
    pmtilesUrl,
    pmtilesResolver,
    clipBbox: clipToBbox ?? bbox,
    loadTile: (pmtiles, url, tile, layerNames) =>
      fetchDecodedTileLayers(
        decodedGeoTileCache,
        decodedGeoTileCacheKey(url, tile, layerNames),
        pmtiles,
        url,
        tile,
        layerNames,
        decodeLayerGeoFeature
      ),
    clipFeature: clipGeoFeatureToBbox,
    dedupe: dedupeGeoFeatures,
  });
}

/** テスト用: デコードキャッシュを空にする */
export function clearDecodedTileCache(): void {
  decodedTileCache.clear();
  decodedGeoTileCache.clear();
  rawTileCache.clear();
  rawTileInflight.clear();
}
