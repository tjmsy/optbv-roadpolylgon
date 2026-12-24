import bboxClip from "@turf/bbox-clip";
import type { Feature, Polygon, Position } from "geojson";
import type { Bbox, GeoFeature, LineFeature, TileCoord } from "./types.js";
import { clipPolygonsToBboxIfNeeded } from "./clip-polygons.js";

function decodeLineGeometry(
  geometry: Feature["geometry"],
  props: Feature["properties"]
): LineFeature[] {
  if (geometry.type === "LineString") {
    if (geometry.coordinates.length < 2) return [];
    return [
      {
        type: "Feature",
        properties: props,
        geometry,
      },
    ];
  }

  if (geometry.type === "MultiLineString") {
    const lines: LineFeature[] = [];
    for (const [partIndex, part] of geometry.coordinates.entries()) {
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

function isFiniteLonLat(coord: Position): boolean {
  return Number.isFinite(coord[0]) && Number.isFinite(coord[1]);
}

/**
 * MVT フィーチャを LineString 群に展開する。
 * MultiLineString は全 part を個別の LineString にする。
 */
export function decodeLayerFeature(
  feature: MvtFeature,
  tile: TileCoord
): LineFeature[] {
  const geojson = feature.toGeoJSON(tile.x, tile.y, tile.z);
  return decodeLineGeometry(geojson.geometry, geojson.properties ?? {});
}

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
    if (!isFiniteLonLat(geometry.coordinates)) return [];
    return [{ type: "Feature", properties: baseProps, geometry }];
  }

  if (geometry.type === "MultiPoint") {
    const points: GeoFeature[] = [];
    for (const [partIndex, coordinates] of geometry.coordinates.entries()) {
      if (!isFiniteLonLat(coordinates)) continue;
      points.push({
        type: "Feature",
        properties: { ...baseProps, _multiPartIndex: partIndex },
        geometry: { type: "Point", coordinates },
      });
    }
    return points;
  }

  if (geometry.type === "LineString" || geometry.type === "MultiLineString") {
    return decodeLineGeometry(geometry, baseProps);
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
  if (!isFiniteLonLat(coord)) return false;
  const [west, south, east, north] = bbox;
  const lon = coord[0]!;
  const lat = coord[1]!;
  return lon >= west && lon <= east && lat >= south && lat <= north;
}

function clipPointFeatureToBbox(feature: GeoFeature, bbox: Bbox): GeoFeature[] {
  if (feature.geometry.type !== "Point") return [];
  if (!pointInsideBbox(feature.geometry.coordinates, bbox)) return [];
  return [feature];
}

function clipPolygonFeatureToBbox(
  feature: GeoFeature,
  bbox: Bbox
): GeoFeature[] {
  if (feature.geometry.type !== "Polygon") return [];
  return clipPolygonsToBboxIfNeeded(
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
  if (feature.geometry.coordinates.length === 0) return null;
  return `polygon:${feature.geometry.coordinates
    .map((ring) => ring.map((coord) => roundCoord(coord)).join(";"))
    .join("|")}`;
}

function pointDedupeKey(feature: GeoFeature): string | null {
  if (feature.geometry.type !== "Point") return null;
  return `point:${roundCoord(feature.geometry.coordinates)}`;
}

/** 隣接タイル由来の重複を除去する（線は向き無視、面は全環、点は座標）。 */
export function dedupeGeoFeatures(features: GeoFeature[]): GeoFeature[] {
  const seenLines = new Set<string>();
  const seen = new Set<string>();
  const result: GeoFeature[] = [];

  for (const feature of features) {
    if (feature.geometry.type === "LineString") {
      const key = lineDedupeKey(feature as LineFeature);
      if (seenLines.has(key)) continue;
      seenLines.add(key);
      result.push(feature);
      continue;
    }

    const key = polygonDedupeKey(feature) ?? pointDedupeKey(feature);
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    result.push(feature);
  }

  return result;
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
  return `${Number(coord[0]).toFixed(digits)},${Number(coord[1]).toFixed(digits)}`;
}

function lineDedupeKey(feature: LineFeature): string {
  const coords = feature.geometry.coordinates;
  const forward = coords.map((coord) => roundCoord(coord)).join(";");
  const reverse = [...coords]
    .reverse()
    .map((coord) => roundCoord(coord))
    .join(";");
  return forward < reverse ? forward : reverse;
}

/** 隣接タイル由来の同一線分を除去する */
export function dedupeLineFeatures(features: LineFeature[]): LineFeature[] {
  const seen = new Set<string>();
  const result: LineFeature[] = [];

  for (const feature of features) {
    const key = lineDedupeKey(feature);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(feature);
  }

  return result;
}
