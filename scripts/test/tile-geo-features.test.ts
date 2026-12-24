import assert from "node:assert/strict";
import { test } from "node:test";
import geojsonVt from "geojson-vt";
import type { Feature, FeatureCollection, Geometry } from "geojson";
import type { PMTiles } from "pmtiles";
import vtpbf from "vt-pbf";
import {
  clipGeoFeatureToBbox,
  decodeLayerGeoFeature,
  dedupeGeoFeatures,
} from "../../src/core/tile-feature-processing.js";
import {
  clearDecodedTileCache,
  fetchLayerFeatures,
  fetchLayerGeoFeatures,
} from "../../src/core/tile-fetch.js";

const tile = { z: 16, x: 58186, y: 25803 };

function mvtFeature(
  geometry: Geometry,
  properties: Feature["properties"] = {}
) {
  return {
    toGeoJSON: () =>
      ({
        type: "Feature",
        properties,
        geometry,
      }) as Feature,
  };
}

test("decodeLayerGeoFeature tags layer and expands multi geometries", () => {
  const point = decodeLayerGeoFeature(
    mvtFeature({ type: "Point", coordinates: [139.7, 35.6] }, { vt_code: 313 }),
    tile,
    "WStrA"
  );
  assert.equal(point.length, 1);
  assert.equal(point[0]?.properties?.optbv_layer, "WStrA");

  const multiPoint = decodeLayerGeoFeature(
    mvtFeature({
      type: "MultiPoint",
      coordinates: [
        [139.7, 35.6],
        [139.71, 35.61],
      ],
    }),
    tile,
    "WStrA"
  );
  assert.equal(multiPoint.length, 2);
  assert.equal(multiPoint[1]?.properties?._multiPartIndex, 1);

  const polygon = decodeLayerGeoFeature(
    mvtFeature({
      type: "Polygon",
      coordinates: [
        [
          [139.7, 35.6],
          [139.71, 35.6],
          [139.71, 35.61],
          [139.7, 35.61],
          [139.7, 35.6],
        ],
      ],
    }),
    tile,
    "BldA"
  );
  assert.equal(polygon[0]?.geometry.type, "Polygon");
  assert.equal(polygon[0]?.properties?.optbv_layer, "BldA");
});

test("decodeLayerGeoFeature expands lines without dropping layer tags", () => {
  const lines = decodeLayerGeoFeature(
    mvtFeature({
      type: "MultiLineString",
      coordinates: [
        [
          [139.7, 35.6],
          [139.71, 35.61],
        ],
        [
          [139.72, 35.62],
          [139.73, 35.63],
        ],
      ],
    }),
    tile,
    "RvrCL"
  );
  assert.equal(lines.length, 2);
  assert.equal(lines[0]?.geometry.type, "LineString");
  assert.equal(lines[0]?.properties?.optbv_layer, "RvrCL");
  assert.equal(lines[1]?.properties?._multiPartIndex, 1);
});

test("clipGeoFeatureToBbox keeps interior points and clips polygons", () => {
  const bbox: [number, number, number, number] = [139.7, 35.6, 139.71, 35.61];
  const inside = clipGeoFeatureToBbox(
    {
      type: "Feature",
      properties: {},
      geometry: { type: "Point", coordinates: [139.705, 35.605] },
    },
    bbox
  );
  const outside = clipGeoFeatureToBbox(
    {
      type: "Feature",
      properties: {},
      geometry: { type: "Point", coordinates: [139.72, 35.605] },
    },
    bbox
  );
  assert.equal(inside.length, 1);
  assert.equal(outside.length, 0);

  const clipped = clipGeoFeatureToBbox(
    {
      type: "Feature",
      properties: { optbv_layer: "BldA" },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [139.705, 35.605],
            [139.72, 35.605],
            [139.72, 35.608],
            [139.705, 35.608],
            [139.705, 35.605],
          ],
        ],
      },
    },
    bbox
  );
  assert.equal(clipped.length, 1);
  assert.equal(clipped[0]?.geometry.type, "Polygon");
  const ring =
    clipped[0]?.geometry.type === "Polygon"
      ? clipped[0].geometry.coordinates[0]
      : [];
  assert.ok(ring?.every((coord) => (coord[0] ?? 0) <= 139.71 + 1e-9));

  const outsidePolygon = clipGeoFeatureToBbox(
    {
      type: "Feature",
      properties: { optbv_layer: "BldA" },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [139.73, 35.63],
            [139.74, 35.63],
            [139.74, 35.64],
            [139.73, 35.64],
            [139.73, 35.63],
          ],
        ],
      },
    },
    bbox
  );
  assert.equal(outsidePolygon.length, 0);
});

test("dedupeGeoFeatures removes duplicate points and polygons with holes", () => {
  const point: Feature = {
    type: "Feature",
    properties: { optbv_layer: "WStrA" },
    geometry: { type: "Point", coordinates: [139.7, 35.6] },
  };
  const polygonWithHole: Feature = {
    type: "Feature",
    properties: { optbv_layer: "WA" },
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [139.7, 35.6],
          [139.72, 35.6],
          [139.72, 35.62],
          [139.7, 35.62],
          [139.7, 35.6],
        ],
        [
          [139.705, 35.605],
          [139.71, 35.605],
          [139.71, 35.61],
          [139.705, 35.61],
          [139.705, 35.605],
        ],
      ],
    },
  };
  const polygonWithoutHole: Feature = {
    ...polygonWithHole,
    geometry: {
      type: "Polygon",
      coordinates: [polygonWithHole.geometry.coordinates[0]!],
    },
  };

  const deduped = dedupeGeoFeatures([
    point,
    { ...point },
    polygonWithHole,
    { ...polygonWithHole, properties: { ...polygonWithHole.properties } },
    polygonWithoutHole,
  ]);
  assert.equal(deduped.filter((f) => f.geometry.type === "Point").length, 1);
  assert.equal(deduped.filter((f) => f.geometry.type === "Polygon").length, 2);
});

test("clipGeoFeatureToBbox leaves interior polygons unchanged", () => {
  const bbox: [number, number, number, number] = [139.7, 35.6, 139.72, 35.62];
  const polygon: Feature = {
    type: "Feature",
    properties: { optbv_layer: "BldA" },
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [139.705, 35.605],
          [139.71, 35.605],
          [139.71, 35.61],
          [139.705, 35.61],
          [139.705, 35.605],
        ],
      ],
    },
  };
  const clipped = clipGeoFeatureToBbox(polygon, bbox);
  assert.deepEqual(clipped, [polygon]);
});

function encodeLayerTile(
  layerName: string,
  features: Feature[],
  z: number,
  x: number,
  y: number
): ArrayBuffer | null {
  const collection: FeatureCollection = {
    type: "FeatureCollection",
    features,
  };
  const tile = new geojsonVt(collection, {
    maxZoom: z,
    indexMaxZoom: z,
  }).getTile(z, x, y);
  if (!tile) return null;
  const bytes = vtpbf.fromGeojsonVt({ [layerName]: tile }, { version: 2 });
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer;
}

function mockPmtilesFromFeatures(
  layerName: string,
  features: Feature[]
): { pmtiles: PMTiles; calls: () => number } {
  let calls = 0;
  const pmtiles = {
    getZxy: async (z: number, x: number, y: number) => {
      calls += 1;
      const data = encodeLayerTile(layerName, features, z, x, y);
      return data ? { data } : undefined;
    },
  } as unknown as PMTiles;
  return { pmtiles, calls: () => calls };
}

test("decodeLayerGeoFeature drops non-finite points", () => {
  const points = decodeLayerGeoFeature(
    mvtFeature({ type: "Point", coordinates: [Number.NaN, 35.6] }),
    tile,
    "Anno"
  );
  assert.equal(points.length, 0);
});

test("fetchLayerGeoFeatures clips to clipToBbox and reuses decoded tiles", async () => {
  clearDecodedTileCache();
  const inside: Feature = {
    type: "Feature",
    properties: { vt_code: 3101 },
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [139.7672, 35.6812],
          [139.7676, 35.6812],
          [139.7676, 35.6816],
          [139.7672, 35.6816],
          [139.7672, 35.6812],
        ],
      ],
    },
  };
  const outsideClip: Feature = {
    type: "Feature",
    properties: { vt_code: 3101 },
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [139.7692, 35.6812],
          [139.7696, 35.6812],
          [139.7696, 35.6816],
          [139.7692, 35.6816],
          [139.7692, 35.6812],
        ],
      ],
    },
  };
  const { pmtiles, calls } = mockPmtilesFromFeatures("BldA", [
    inside,
    outsideClip,
  ]);
  const request = {
    bbox: [139.766, 35.68, 139.771, 35.683] as [number, number, number, number],
    clipToBbox: [139.767, 35.681, 139.768, 35.682] as [
      number,
      number,
      number,
      number,
    ],
    zoom: 16,
    layers: ["BldA"],
    pmtilesUrl: "mock://optbv-geo",
    pmtilesResolver: () => pmtiles,
  };

  const first = await fetchLayerGeoFeatures(request);
  const afterFirst = calls();
  assert.ok(afterFirst > 0);
  assert.equal(first.layers.BldA?.length, 1);
  assert.equal(first.layers.BldA?.[0]?.properties?.optbv_layer, "BldA");
  assert.equal(first.layers.BldA?.[0]?.geometry.type, "Polygon");

  const second = await fetchLayerGeoFeatures(request);
  assert.equal(calls(), afterFirst);
  assert.equal(second.layers.BldA?.length, 1);
});

test("fetchLayerFeatures still decodes and clips line tiles", async () => {
  clearDecodedTileCache();
  const line: Feature = {
    type: "Feature",
    properties: { vt_code: 2722 },
    geometry: {
      type: "LineString",
      coordinates: [
        [139.7672, 35.6812],
        [139.7678, 35.6818],
      ],
    },
  };
  const { pmtiles } = mockPmtilesFromFeatures("RdCL", [line]);
  const result = await fetchLayerFeatures({
    bbox: [139.767, 35.681, 139.768, 35.682],
    zoom: 16,
    layers: ["RdCL"],
    pmtilesUrl: "mock://optbv-lines",
    pmtilesResolver: () => pmtiles,
  });
  assert.ok((result.layers.RdCL?.length ?? 0) >= 1);
  assert.equal(result.layers.RdCL?.[0]?.geometry.type, "LineString");
});

test("line and geo fetches share raw tile loads", async () => {
  clearDecodedTileCache();
  let calls = 0;
  const pmtiles = {
    getZxy: async () => {
      calls += 1;
      return null;
    },
  } as unknown as PMTiles;
  const bbox: [number, number, number, number] = [
    139.767, 35.681, 139.768, 35.682,
  ];
  const resolver = () => pmtiles;
  const request = {
    bbox,
    zoom: 16,
    layers: ["RdCL"],
    pmtilesUrl: "mock://optbv",
    pmtilesResolver: resolver,
  };

  const [lines, geo] = await Promise.all([
    fetchLayerFeatures(request),
    fetchLayerGeoFeatures(request),
  ]);
  assert.equal(calls, lines.processedTiles.length);
  assert.equal(geo.processedTiles.length, lines.processedTiles.length);
});
