import { DOTTED_STRETCHES } from "@/data/dotted-stretches";
import {
  sliceSegmentBetweenStops,
  softenPathCorners,
  splitSegmentForDotting,
} from "@/lib/map-utils";
import { createPathSampler } from "@/lib/vehicle-path";
import type {
  Coordinate,
  CorridorRoute,
  TransportMode,
} from "@/types/map";

// Every built line carries traffic. Corridors used to animate only the six
// longest rail and twelve longest ship legs each, which was fine while a
// corridor was a handful of long hauls; once the lines were redrawn city to
// city (East-West alone has ~80 rail legs) most of Europe, Iran and
// Turkmenistan sat still. Now each solid run gets its own vehicle, and long
// runs get extra ones spaced along them so a long haul is never empty for most
// of its loop.

// A solid run gets one more vehicle per this much path length (degrees), up to
// MAX_VEHICLES_PER_RUN. Roughly 1,000 km at these latitudes.
const PATH_LENGTH_PER_VEHICLE = 10;
const MAX_VEHICLES_PER_RUN = 3;

// Runs shorter than this (degrees, ~5 km) are slivers left by dotting or a
// junction; a vehicle there would only flicker in place.
const MIN_RUN_LENGTH = 0.05;

// Corridors whose traffic reads as a single freight flow out of Asia toward
// Europe. Every vehicle on them travels toward decreasing longitude instead of
// alternating direction, so the corridor tells one story rather than looking
// like shuttle traffic. Feeder branches orient correctly too: on East-West,
// Kunming-Hanoi and Kunming-Fangcheng flip to run inbound from the ports; on
// North-West, the Trans-Siberian arm and the Japan/Korea sea legs run inbound
// from the Pacific toward Moscow.
//
// `middle-corridor` and `eurasian-corridor` are the legacy ids of the same two
// corridors in the corridors.ts seed set, used when the admin store is missing.
const WESTBOUND_ROUTE_IDS = new Set([
  "east-west",
  "middle-corridor",
  "north-west",
  "eurasian-corridor",
]);

/** One stretch of a journey: part or all of a single segment, in travel order. */
interface PinnedLeg {
  segmentId: string;
  fromStopId: string;
  toStopId: string;
}

interface PinnedVehicle {
  /** Short slug used in the plan key. */
  id: string;
  routeId: string;
  /** Stitched head to tail into one continuous path. */
  legs: PinnedLeg[];
  /**
   * Where in its own loop the vehicle starts, 0-1. Left unset the layer spaces
   * vehicles out by plan order; pinning it to the same value on two journeys
   * makes them depart together.
   */
  startFraction?: number;
}

// Journeys stakeholders expect to see running at all times. Without these the
// longest-N heuristic decides: the Caspian ship's direction depended on its
// position in the flattened list, Baku-Kars never placed against the six
// longest rail hauls, and no vehicle ever crossed a segment boundary.
// Segment and stop ids follow the production data, where East-West starts
// the BTK line at the new Port of Baku (Alat) and North-West reaches Kars via
// Ganja. A pin whose ids drift is skipped silently, and its line then falls
// back to the ordinary one-vehicle-per-line rule, so nothing goes still.
const PINNED_VEHICLES: PinnedVehicle[] = [
  // The Caspian crossing, always sailing Aktau -> Baku.
  {
    id: "aktau-baku",
    routeId: "east-west",
    legs: [
      {
        segmentId: "east-west-aktau-port-of-baku",
        fromStopId: "aktau",
        toStopId: "port-of-baku",
      },
    ],
  },
  // The Azerbaijani leg of the BTK line, Port of Baku - Ganja - Boyuk Kasik.
  {
    id: "baku-boyuk-kasik",
    routeId: "east-west",
    legs: [
      {
        segmentId: "east-west-btk",
        fromStopId: "port-of-baku",
        toStopId: "boyuk-kasik",
      },
    ],
  },
  // The North-West corridor runs two trains that leave on the same beat: one
  // down the Caspian shore from Moscow to Baku, one west out of Baku along
  // BTK. Both are spelled out because the first runs against the corridor's
  // westbound default, and both pin startFraction so they stay in step.
  {
    id: "moscow-baku",
    routeId: "north-west",
    startFraction: 0,
    legs: [
      {
        segmentId: "north-west-main-1",
        fromStopId: "moscow",
        toStopId: "yalama",
      },
      {
        // Drawn Baku -> Yalama; sliced in reverse.
        segmentId: "north-west-baku-port-yalama",
        fromStopId: "yalama",
        toStopId: "baku-port",
      },
    ],
  },
  {
    id: "baku-kars",
    routeId: "north-west",
    startFraction: 0,
    legs: [
      {
        // Drawn Ganja -> Baku; sliced in reverse.
        segmentId: "north-west-ganja-baku-port",
        fromStopId: "baku-port",
        toStopId: "ganja",
      },
      {
        segmentId: "north-west-btk",
        fromStopId: "ganja",
        toStopId: "kars",
      },
    ],
  },
];

export interface VehiclePlan {
  /** Stable identifier, useful for tests and debugging. */
  key: string;
  mode: TransportMode;
  /** Softened render path the vehicle rides, in authoring order. */
  coordinates: Coordinate[];
  /** True when the vehicle travels from the end of `coordinates` to the start. */
  reversed: boolean;
  speed: number;
  /** Fixed start phase, 0-1; unset means the layer spaces the vehicle by order. */
  startFraction?: number;
}

function pathLength(coordinates: Coordinate[]): number {
  return createPathSampler(coordinates).totalLength;
}

/**
 * Direction that carries a vehicle toward Europe.
 *
 * Derived from the path's own geometry rather than a hand-maintained list of
 * segment orientations, so it keeps working as route data is edited.
 */
function isEastbound(coordinates: Coordinate[]): boolean {
  return coordinates[coordinates.length - 1][1] > coordinates[0][1];
}

function planPinnedVehicles(routes: CorridorRoute[]): {
  plans: VehiclePlan[];
  pinnedSegmentIds: Set<string>;
} {
  const plans: VehiclePlan[] = [];
  const pinnedSegmentIds = new Set<string>();

  PINNED_VEHICLES.forEach((pinned) => {
    const route = routes.find((candidate) => candidate.id === pinned.routeId);

    // Silently skipped when a corridor is filtered out, a mode is disabled, or
    // the underlying route data has moved on. Pinned data must never break the
    // whole layer.
    if (!route) {
      return;
    }

    const coordinates: Coordinate[] = [];
    const touchedSegmentIds: string[] = [];
    let mode: TransportMode | null = null;

    for (const leg of pinned.legs) {
      const segment = route.segments.find(
        (candidate) => candidate.id === leg.segmentId,
      );
      const slice =
        segment &&
        sliceSegmentBetweenStops(segment, leg.fromStopId, leg.toStopId);

      // A journey is all or nothing: a missing leg would teleport the vehicle
      // across the gap, which reads worse than not running it at all.
      if (!segment || !slice) {
        return;
      }

      mode ??= segment.mode;
      touchedSegmentIds.push(segment.id);

      slice.forEach((coordinate) => {
        const previous = coordinates[coordinates.length - 1];

        // Consecutive legs meet at a shared stop; keep the junction once.
        if (
          !previous ||
          previous[0] !== coordinate[0] ||
          previous[1] !== coordinate[1]
        ) {
          coordinates.push(coordinate);
        }
      });
    }

    // Softened as one path so multi-leg journeys round their junction corners
    // the same way the drawn lines do.
    const path = softenPathCorners(coordinates);

    if (!mode || pathLength(path) <= 0) {
      return;
    }

    touchedSegmentIds.forEach((segmentId) => {
      pinnedSegmentIds.add(`${route.id}:${segmentId}`);
    });

    plans.push({
      key: `${route.id}:${pinned.id}`,
      mode,
      coordinates: path,
      // Legs are already stitched in travel order.
      reversed: false,
      speed: route.animationSpeed,
      startFraction: pinned.startFraction,
    });
  });

  return { plans, pinnedSegmentIds };
}

/** Stable 0-1 phase derived from a key, so reloads look the same. */
function phaseFromKey(key: string): number {
  let hash = 0;

  for (let index = 0; index < key.length; index += 1) {
    hash = (hash * 31 + key.charCodeAt(index)) >>> 0;
  }

  return (hash % 1000) / 1000;
}

/**
 * Chooses which segments carry a vehicle, along which path, and in which
 * direction. Kept free of Leaflet so it stays unit-testable; the layer only
 * turns the result into SVG nodes.
 */
export function planVehicles(routes: CorridorRoute[]): VehiclePlan[] {
  const { plans: pinnedPlans, pinnedSegmentIds } = planPinnedVehicles(routes);

  const filledPlans = routes.flatMap((route) => {
    let alternation = 0;

    return route.segments.flatMap((segment) => {
      // A pinned vehicle already runs this line; a second one would double up.
      if (pinnedSegmentIds.has(`${route.id}:${segment.id}`)) {
        return [];
      }

      // Vehicles only ride built track: a segment with a dotted (unbuilt)
      // stretch carries traffic on each solid run, or nothing if fully dotted.
      const runs = splitSegmentForDotting(route.id, segment, DOTTED_STRETCHES)
        .solid.map((run) => ({ run, length: pathLength(run) }))
        .filter(({ length }) => length >= MIN_RUN_LENGTH)
        .sort((a, b) => b.length - a.length);

      return runs.flatMap(({ run, length }, runIndex): VehiclePlan[] => {
        // The longest run keeps the bare segment key.
        const runKey = `${route.id}:${segment.id}${runIndex === 0 ? "" : `#${runIndex + 1}`}`;
        // Corridors outside the westbound set keep alternating traffic so both
        // freight directions stay visible.
        const reversed = WESTBOUND_ROUTE_IDS.has(route.id)
          ? isEastbound(run)
          : alternation++ % 2 === 1;
        const count = Math.min(
          MAX_VEHICLES_PER_RUN,
          Math.max(1, Math.round(length / PATH_LENGTH_PER_VEHICLE)),
        );

        if (count === 1) {
          return [{ key: runKey, mode: segment.mode, coordinates: run, reversed, speed: route.animationSpeed }];
        }

        // Several vehicles on one run share a direction and are spread evenly
        // around the loop, so they never bunch up.
        const base = phaseFromKey(runKey);

        return Array.from({ length: count }, (_, index) => ({
          key: index === 0 ? runKey : `${runKey}@${index + 1}`,
          mode: segment.mode,
          coordinates: run,
          reversed,
          speed: route.animationSpeed,
          startFraction: (base + index / count) % 1,
        }));
      });
    });
  });

  return [...pinnedPlans, ...filledPlans];
}
