export {
  registerRoadSurfaceProtocol,
  type RoadSurfaceProtocolOptions,
  type RoadSurfaceProtocolRegistration,
} from "./road-surface-protocol.js";
export { generateRoadSurface } from "../core/road-surface.js";
export { fetchLayerGeoFeatures } from "../core/tile-fetch.js";
export {
  GSI_OPTIMAL_BVMAP_PMTILES,
  PMTILES_MAX_ZOOM,
} from "../core/types.js";
export type {
  FetchLayerGeoFeaturesOptions,
  FetchLayerGeoFeaturesResult,
  GeoFeature,
  RoadSurfaceOptions,
  RoadSurfaceResult,
} from "../core/types.js";
