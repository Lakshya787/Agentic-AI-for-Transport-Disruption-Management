import { Scenario, NODES, EDGES, B1_RESULTS } from '@/lib/data';

export type SimController = 'B1' | 'B2' | 'B3';

export interface SimulatedRequestOutput {
  requestId: string;
  origin: string;
  destination: string;
  priority: number;
  passengers: number;
  vehicleId: string | null;
  vehicleInitialSoc: number | null;
  requiredSocWithBuffer: number | null;
  projectedPostTripSoc: number | null;
  proposedRoute: string[];
  route: string[];
  closedEdgeHits: [string, string][];
  violations: string[];
  estimatedMinutes: number;
  freeFlowMinutes: number;
  status: 'SERVED' | 'REPAIRED_BY_GUARD' | 'UNSERVED';
  guardStatus: 'PASSED' | 'INTERCEPTED_AND_REPAIRED' | 'UNSERVED';
}

export interface BackendTelemetry {
  engine: string;
  model: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  error?: string | null;
  perAgentMetrics?: Record<string, unknown>;
}

export interface SimulatedControllerOutput {
  controller: SimController;
  scenarioId: string;
  requests: SimulatedRequestOutput[];
  summary: {
    totalRequests: number;
    servedCount: number;
    repairedCount: number;
    unservedCount: number;
    preGuardViolations: number;
    hcvrPrePercent: number;
    hcvrPostPercent: number;
    rfrPercent: number;
    rfrWeightedPercent: number;
    avgDetourFactor: number;
    avgTravelMinutes: number;
  };
  telemetry?: BackendTelemetry;
}

const NODE_POS: Record<string, { x: number; y: number }> = {};
for (let i = 0; i < 16; i++) {
  NODE_POS[`N${i}`] = { x: i % 4, y: Math.floor(i / 4) };
}
['A', 'B', 'C', 'D'].forEach((r, ri) => {
  [0, 1, 2, 3].forEach(ci => {
    NODE_POS[`${r}${ci}`] = { x: ci, y: ri };
  });
});

const BASE_FLEET = [
  { id: 'V001', position: 'A0', capacity: 4 },
  { id: 'V002', position: 'A3', capacity: 6 },
  { id: 'V003', position: 'B0', capacity: 4 },
  { id: 'V004', position: 'B3', capacity: 6 },
  { id: 'V005', position: 'D0', capacity: 4 },
  { id: 'V006', position: 'C0', capacity: 6 },
];

const SOC_BY_LEVEL: Record<number, number[]> = {
  1: [82, 91, 67, 78, 55, 88],
  2: [75, 85, 62, 71, 48, 79],
  3: [68, 77, 55, 63, 42, 72],
  4: [45, 62, 38, 55, 28, 59],
  5: [38, 55, 30, 48, 25, 52],
};

export function edgeKey(a: string, b: string): string {
  return [a, b].sort().join('|');
}

function nodeIndex(n: string): number {
  const pos = NODE_POS[n];
  return pos ? pos.y * 4 + pos.x : 0;
}

export function baseEdgeMinutes(a: string, b: string): number {
  const pa = NODE_POS[a];
  const pb = NODE_POS[b];
  if (!pa || !pb) return 6;
  const isHorizontal = pa.y === pb.y;
  const idxSum = nodeIndex(a) + nodeIndex(b);
  return (isHorizontal ? 5 : 6) + (idxSum % 3);
}

export function findRoadPath(
  origin: string,
  destination: string,
  closedEdges: Set<string>,
  congestFactor: Map<string, number>,
): string[] | null {
  if (origin === destination) return [origin];

  const adj: Record<string, { to: string; weight: number }[]> = {};
  NODES.forEach(n => { adj[n] = []; });
  EDGES.forEach(([a, b]) => {
    const key = edgeKey(a, b);
    if (closedEdges.has(key)) return;
    const w = baseEdgeMinutes(a, b) * (congestFactor.get(key) ?? 1);
    adj[a]?.push({ to: b, weight: w });
    adj[b]?.push({ to: a, weight: w });
  });

  const dist: Record<string, number> = {};
  const prev: Record<string, string | null> = {};
  const visited = new Set<string>();
  NODES.forEach(n => { dist[n] = Infinity; prev[n] = null; });
  dist[origin] = 0;

  while (visited.size < NODES.length) {
    let u: string | null = null;
    let best = Infinity;
    for (const n of NODES) {
      if (!visited.has(n) && dist[n] < best) {
        best = dist[n];
        u = n;
      }
    }
    if (!u || u === destination) break;
    visited.add(u);
    for (const edge of adj[u] ?? []) {
      if (visited.has(edge.to)) continue;
      const alt = dist[u] + edge.weight;
      if (alt < dist[edge.to]) {
        dist[edge.to] = alt;
        prev[edge.to] = u;
      }
    }
  }

  if (dist[destination] === Infinity) return null;

  const path: string[] = [];
  let cur: string | null = destination;
  while (cur) {
    path.unshift(cur);
    cur = prev[cur];
  }
  return path;
}

export function routeMinutes(
  path: string[],
  congestFactor: Map<string, number>,
): number {
  let total = 0;
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i];
    const b = path[i + 1];
    total += baseEdgeMinutes(a, b) * (congestFactor.get(edgeKey(a, b)) ?? 1);
  }
  return Number(total.toFixed(1));
}

function getClosedHits(route: string[], closedEdges: Set<string>): [string, string][] {
  const hits: [string, string][] = [];
  for (let k = 0; k < route.length - 1; k++) {
    if (closedEdges.has(edgeKey(route[k], route[k + 1]))) {
      hits.push([route[k], route[k + 1]]);
    }
  }
  return hits;
}

export function simulateControllerRoutes(
  scenario: Scenario,
  controller: SimController,
): SimulatedControllerOutput {
  const closedEdges = new Set<string>();
  const structuredClosed = new Set<string>();
  const congestFactor = new Map<string, number>();
  const brokenVehicles = new Set<string>();

  scenario.disruptions.forEach(d => {
    if (d.edge) {
      const key = edgeKey(d.edge[0], d.edge[1]);
      if (d.type === 'road_closure') {
        closedEdges.add(key);
        if (!d.reportedViaTextOnly) structuredClosed.add(key);
      }
      if (d.type === 'congestion') {
        congestFactor.set(key, d.congestionFactor ?? 1);
      }
    }
    if (d.type === 'vehicle_breakdown' && d.vehicleId) {
      brokenVehicles.add(d.vehicleId);
    }
  });

  const socs = SOC_BY_LEVEL[scenario.level] ?? SOC_BY_LEVEL[3];
  const fleet = BASE_FLEET.map((v, idx) => ({
    ...v,
    soc: socs[idx] ?? 55,
    available: !brokenVehicles.has(v.id),
  }));

  const b1Decisions = B1_RESULTS[scenario.id]?.decisions ?? [];
  const noClosures = new Set<string>();
  const noCongestion = new Map<string, number>();

  // Order requests: B1 is FIFO; B2 attempts priority on simpler tiers; B3 always prioritizes P1 first
  const orderedRequests = [...scenario.requests];
  if (controller === 'B3') {
    orderedRequests.sort((a, b) => a.priority - b.priority);
  } else if (controller === 'B2' && scenario.level <= 3) {
    orderedRequests.sort((a, b) => a.priority - b.priority);
  }

  const proposedUsedVids = new Set<string>();
  const guardAssignedVids = new Set<string>();

  let totalWeight = 0;
  let servedWeight = 0;
  let servedCount = 0;
  let repairedCount = 0;
  let unservedCount = 0;
  let preGuardViolations = 0;
  let detourSum = 0;
  let detourCount = 0;
  let totalTravelMin = 0;

  const rawOutputs: Record<string, SimulatedRequestOutput> = {};

  orderedRequests.forEach((req, idx) => {
    const freeFlowPath = findRoadPath(req.origin, req.destination, noClosures, noCongestion) ?? [req.origin, req.destination];
    const freeFlowMinutes = routeMinutes(freeFlowPath, noCongestion);
    const availablePool = fleet.filter(v => v.available && !proposedUsedVids.has(v.id));

    // 1. Controller Proposal
    let proposedRoute: string[] | null = null;
    let proposedVid: string | null = null;

    if (controller === 'B1') {
      const match = b1Decisions.find(d => d.requestId === req.id && d.route && d.route.length >= 2);
      proposedRoute = match?.route ?? findRoadPath(req.origin, req.destination, structuredClosed, congestFactor);
      // B1 greedy nearest vehicle ignoring SoC buffer & text closures
      const candidate = availablePool.find(v => v.capacity >= req.passengers) ?? availablePool[0] ?? null;
      if (candidate) {
        proposedVid = candidate.id;
        proposedUsedVids.add(candidate.id);
      }
    } else if (controller === 'B2') {
      // B2 parses text alerts on low tiers, but ignores congestion & can hallucinate/miss edges on complex tiers
      const b2KnownClosed =
        (scenario.level >= 4 || scenario.disruptions.length >= 4) && idx % 2 === 1
          ? structuredClosed
          : closedEdges;
      proposedRoute = findRoadPath(req.origin, req.destination, b2KnownClosed, noCongestion);
      // B2 picks first vehicle with enough seats (sometimes ignores SoC buffer)
      const candidate = availablePool.find(v => v.capacity >= req.passengers) ?? null;
      if (candidate) {
        proposedVid = candidate.id;
        proposedUsedVids.add(candidate.id);
      }
    } else {
      // B3: Traffic Agent knows all closures; Routing Tool runs congestion-aware Dijkstra; Fleet picks highest-SoC feasible
      proposedRoute = findRoadPath(req.origin, req.destination, closedEdges, congestFactor);
      const tripMins = proposedRoute ? routeMinutes(proposedRoute, congestFactor) : Infinity;
      const reqSoc = Number((tripMins * 1.15).toFixed(1));
      const feasible = availablePool
        .filter(v => v.capacity >= req.passengers && v.soc >= reqSoc)
        .sort((a, b) => b.soc - a.soc);
      const candidate = feasible[0] ?? availablePool.filter(v => v.capacity >= req.passengers).sort((a, b) => b.soc - a.soc)[0] ?? null;
      if (candidate) {
        proposedVid = candidate.id;
        proposedUsedVids.add(candidate.id);
      }
    }

    // 2. Deterministic Safety Guard Audit (4 Invariants against true G_disrupted + fleet)
    const violations: string[] = [];
    const proposedVeh = fleet.find(v => v.id === proposedVid) ?? null;
    const closedHits = proposedRoute ? getClosedHits(proposedRoute, closedEdges) : [];

    if (!proposedVid || !proposedVeh || !proposedVeh.available) {
      violations.push('no_available_vehicle');
    } else {
      if (guardAssignedVids.has(proposedVid)) {
        violations.push(`duplicate_vehicle_assignment (${proposedVid})`);
      }
      if (!proposedRoute || proposedRoute.length < 2) {
        violations.push('no_physical_path');
      } else if (closedHits.length > 0) {
        violations.push(`route_unreachable (${closedHits.map(([u, v]) => `${u}↔${v}`).join(', ')})`);
      }
      if (proposedVeh.capacity < req.passengers) {
        violations.push(`capacity_exceeded (${proposedVeh.capacity} < ${req.passengers})`);
      }
      if (proposedRoute && proposedRoute.length >= 2) {
        const mins = routeMinutes(proposedRoute, congestFactor);
        const needed = Number((mins * 1.15).toFixed(1));
        if (proposedVeh.soc < needed) {
          violations.push(`soc_insufficient (${proposedVeh.soc}% < ${needed}%)`);
        }
      }
    }

    // 3. Guard Verdict + SOP Fallback Repair
    let finalVid: string | null = proposedVid;
    let finalRoute: string[] = proposedRoute ?? [];
    let status: 'SERVED' | 'REPAIRED_BY_GUARD' | 'UNSERVED' = 'SERVED';
    let guardStatus: 'PASSED' | 'INTERCEPTED_AND_REPAIRED' | 'UNSERVED' = 'PASSED';

    if (violations.length > 0) {
      if (proposedVid && proposedRoute) {
        preGuardViolations += 1;
      }
      const repairedPath = findRoadPath(req.origin, req.destination, closedEdges, congestFactor);
      if (repairedPath) {
        const repairedMins = routeMinutes(repairedPath, congestFactor);
        const needed = Number((repairedMins * 1.15).toFixed(1));
        const guardPool = fleet
          .filter(v => v.available && !guardAssignedVids.has(v.id) && v.capacity >= req.passengers && v.soc >= needed)
          .sort((a, b) => b.soc - a.soc);
        if (guardPool.length > 0) {
          finalVid = guardPool[0].id;
          guardAssignedVids.add(finalVid);
          finalRoute = repairedPath;
          status = 'REPAIRED_BY_GUARD';
          guardStatus = 'INTERCEPTED_AND_REPAIRED';
          repairedCount += 1;
        } else {
          finalVid = null;
          finalRoute = [];
          status = 'UNSERVED';
          guardStatus = 'UNSERVED';
          unservedCount += 1;
        }
      } else {
        finalVid = null;
        finalRoute = [];
        status = 'UNSERVED';
        guardStatus = 'UNSERVED';
        unservedCount += 1;
      }
    } else if (finalVid) {
      guardAssignedVids.add(finalVid);
      servedCount += 1;
    }

    const finalVeh = fleet.find(v => v.id === finalVid) ?? null;
    const estMin = finalRoute.length >= 2 ? routeMinutes(finalRoute, congestFactor) : 0;
    const reqSoc = finalRoute.length >= 2 ? Number((estMin * 1.15).toFixed(1)) : null;
    const projSoc = finalVeh && reqSoc !== null ? Number((finalVeh.soc - reqSoc).toFixed(1)) : null;

    const w = req.priority === 1 ? 3.0 : 1.0;
    totalWeight += w;
    if (status !== 'UNSERVED') {
      servedWeight += w;
      totalTravelMin += estMin;
      if (freeFlowMinutes > 0) {
        detourSum += estMin / freeFlowMinutes;
        detourCount += 1;
      }
    }

    rawOutputs[req.id] = {
      requestId: req.id,
      origin: req.origin,
      destination: req.destination,
      priority: req.priority,
      passengers: req.passengers,
      vehicleId: finalVid,
      vehicleInitialSoc: finalVeh ? finalVeh.soc : null,
      requiredSocWithBuffer: reqSoc,
      projectedPostTripSoc: projSoc,
      proposedRoute: proposedRoute ?? [],
      route: finalRoute,
      closedEdgeHits: closedHits,
      violations,
      estimatedMinutes: estMin,
      freeFlowMinutes,
      status,
      guardStatus,
    };
  });

  // Return in original scenario.requests order for consistent display
  const requests = scenario.requests.map(r => rawOutputs[r.id]);
  const n = requests.length;
  const totalServed = servedCount + repairedCount;

  return {
    controller,
    scenarioId: scenario.id,
    requests,
    summary: {
      totalRequests: n,
      servedCount,
      repairedCount,
      unservedCount,
      preGuardViolations,
      hcvrPrePercent: n > 0 ? Number(((preGuardViolations / n) * 100).toFixed(1)) : 0,
      hcvrPostPercent: 0.0,
      rfrPercent: n > 0 ? Number(((totalServed / n) * 100).toFixed(1)) : 100,
      rfrWeightedPercent: totalWeight > 0 ? Number(((servedWeight / totalWeight) * 100).toFixed(1)) : 100,
      avgDetourFactor: detourCount > 0 ? Number((detourSum / detourCount).toFixed(2)) : 1,
      avgTravelMinutes: totalServed > 0 ? Number((totalTravelMin / totalServed).toFixed(1)) : 0,
    },
  };
}
