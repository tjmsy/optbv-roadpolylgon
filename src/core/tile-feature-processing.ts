import bboxClip from "@turf/bbox-clip";
import type { Feature, Polygon, Position } from "geojson";
import type { Bbox, GeoFeature, LineFeature, TileCoord } from "./types.js";
import { clipPolygonsToBbox } from "./clip-polygons.js";

/**
 * MVT フィーチャを LineString 群に展開する。
 * MultiLineString は全 part を個別の LineString にする。
 */
export function decodeLayerFeature(
  feature: { toGeoJSON: (x: number, y: number, z: number) => GeoJSON.Feature },
  tile: TileCoord
): LineFeature[] {
  const geojson = feature.toGeoJSON(tile.x, tile.y, tile.z);
  const props = geojson.properties ?? {};

  if (geojson.geometry.type === "LineString") {
    if (geojson.geometry.coordinates.length < 2) return [];
    return [
      {
        type: "Feature",
        properties: props,
        geometry: geojson.geometry,
      },
    ];
  }

  if (geojson.geometry.type === "MultiLineString") {
    const lines: LineFeature[] = [];
    for (const [partIndex, part] of geojson.geometry.coordinates.entries()) {
      if (!part || part.length < 2) continue;
      lines.push({
        type: "Feature",
        properties: {
          ...props,
          _multiPartIndex: partIndex,
        },
        geometry: {
          type: "LineString",
          coordinates: part,
        },
      });
    }
    return lines;
  }

  return [];
}

type MvtFeature = {
  toGeoJSON: (x: number, y: number, z: number) => Feature;
};

/**
 * MVT フィーチャを GeoJSON Feature 群に展開する（線・面・点）。
 * 各 properties に `optbv_layer` を付与する。
 */
export function decodeLayerGeoFeature(
  feature: MvtFeature,
  tile: TileCoord,
  optbvLayer: string
): GeoFeature[] {
  const geojson = feature.toGeoJSON(tile.x, tile.y, tile.z);
  const baseProps = { ...(geojson.properties ?? {}), optbv_layer: optbvLayer };
  const geometry = geojson.geometry;

  if (geometry.type === "Point") {
    return [{ type: "Feature", properties: baseProps, geometry }];
  }

  if (geometry.type === "MultiPoint") {
    return geometry.coordinates.map((coordinates, partIndex) => ({
      type: "Feature" as const,
      properties: { ...baseProps, _multiPartIndex: partIndex },
      geometry: { type: "Point" as const, coordinates },
    }));
  }

  if (geometry.type === "LineString" || geometry.type === "MultiLineString") {
    return decodeLayerFeature(feature, tile).map((line) => ({
      ...line,
      properties: { ...line.properties, optbv_layer: optbvLayer },
    }));
  }

  if (geometry.type === "Polygon") {
    const ring = geometry.coordinates[0];
    if (!ring || ring.length < 4) return [];
    return [{ type: "Feature", properties: baseProps, geometry }];
  }

  if (geometry.type === "MultiPolygon") {
    const out: GeoFeature[] = [];
    for (const [partIndex, polygon] of geometry.coordinates.entries()) {
      const ring = polygon[0];
      if (!ring || ring.length < 4) continue;
      out.push({
        type: "Feature",
        properties: { ...baseProps, _multiPartIndex: partIndex },
        geometry: { type: "Polygon", coordinates: polygon },
      });
    }
    return out;
  }

  return [];
}

function pointInsideBbox(coord: Position, bbox: Bbox): boolean {
  const [west, south, east, north] = bbox;
  const lon = coord[0]!;
  const lat = coord[1]!;
  return lon >= west && lon <= east && lat >= south && lat <= north;
}

function clipPointFeatureToBbox(
  feature: GeoFeature,
  bbox: Bbox
): GeoFeature[] {
  if (feature.geometry.type !== "Point") return [];
  if (!pointInsideBbox(feature.geometry.coordinates, bbox)) return [];
  return [feature];
}

function clipPolygonFeatureToBbox(
  feature: GeoFeature,
  bbox: Bbox
): GeoFeature[] {
  if (feature.geometry.type !== "Polygon") return [];
  return clipPolygonsToBbox(
    [feature as Feature<Polygon>],
    bbox
  ) as GeoFeature[];
}

/** 線・面・点を bbox でクリップする。 */
export function clipGeoFeatureToBbox(
  feature: GeoFeature,
  bbox: Bbox
): GeoFeature[] {
  switch (feature.geometry.type) {
    case "LineString":
    case "MultiLineString":
      return clipLineFeatureToBbox(feature as LineFeature, bbox);
    case "Polygon":
      return clipPolygonFeatureToBbox(feature, bbox);
    case "Point":
      return clipPointFeatureToBbox(feature, bbox);
    default:
      return [];
  }
}

function polygonDedupeKey(feature: GeoFeature): string | null {
  if (feature.geometry.type !== "Polygon") return null;
  const ring = feature.geometry.coordinates[0];
  if (!ring?.length) return null;
  return ring.map((c) => roundCoord(c)).join(";");
}

/** 隣接タイル由来の重複を除去する（線は向き無視、面は外環キー）。 */
export function dedupeGeoFeatures(features: GeoFeature[]): GeoFeature[] {
  const lineFeatures = features.filter(
    (f) => f.geometry.type === "LineString"
  ) as LineFeature[];
  const nonLines = features.filter((f) => f.geometry.type !== "LineString");

  const dedupedLines = dedupeLineFeatures(lineFeatures);
  const seenPolygons = new Set<string>();
  const dedupedRest: GeoFeature[] = [];

  for (const feature of nonLines) {
    const key = polygonDedupeKey(feature);
    if (key) {
      if (seenPolygons.has(key)) continue;
      seenPolygons.add(key);
    }
    dedupedRest.push(feature);
  }

  return [...dedupedLines, ...dedupedRest];
}

/** 複数地物を bbox でクリップし、重複を除去する。 */
export function clipGeoFeaturesToBbox(
  features: GeoFeature[],
  bbox: Bbox
): GeoFeature[] {
  return dedupeGeoFeatures(
    features.flatMap((feature) => clipGeoFeatureToBbox(feature, bbox))
  );
}

/**
 * LineString を bbox で厳密にクリップする。
 * 交差するが頂点がすべて外にある線も、内部セグメントが残る。
 */
export function clipLineFeatureToBbox(
  feature: LineFeature,
  bbox: Bbox
): LineFeature[] {
  try {
    const clipped = bboxClip(feature, bbox);
    if (!clipped?.geometry) return [];

    if (clipped.geometry.type === "LineString") {
      if (clipped.geometry.coordinates.length < 2) return [];
      return [
        {
          type: "Feature",
          properties: feature.properties ?? {},
          geometry: clipped.geometry,
        },
      ];
    }

    if (clipped.geometry.type === "MultiLineString") {
      const lines: LineFeature[] = [];
      for (const part of clipped.geometry.coordinates) {
        if (!part || part.length < 2) continue;
        lines.push({
          type: "Feature",
          properties: feature.properties ?? {},
          geometry: { type: "LineString", coordinates: part },
        });
      }
      return lines;
    }
  } catch {
    return [];
  }

  return [];
}

/** 複数 LineString を bbox で厳密クリップし、隣接タイル由来の重複を除去する。 */
export function clipLineFeaturesToBbox(
  features: LineFeature[],
  bbox: Bbox
): LineFeature[] {
  return dedupeLineFeatures(
    features.flatMap((feature) => clipLineFeatureToBbox(feature, bbox))
  );
}

function roundCoord(coord: Position, digits = 7): string {
  return `${coord[0].toFixed(digits)},${coord[1].toFixed(digits)}`;
}

/** 隣接タイル由来の同一線分を除去する */
export function dedupeLineFeatures(features: LineFeature[]): LineFeature[] {
  const seen = new Set<string>();
  const result: LineFeature[] = [];

  for (const feature of features) {
    const coords = feature.geometry.coordinates;
    const forward = coords.map((c) => roundCoord(c)).join(";");
    const reverse = [...coords]
      .reverse()
      .map((c) => roundCoord(c))
      .join(";");
    const key = forward < reverse ? forward : reverse;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(feature);
  }

  return result;
}
