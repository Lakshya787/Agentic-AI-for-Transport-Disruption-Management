#!/usr/bin/env python3
"""
FastAPI Backend for Transport Disruption Management
===================================================
Exposes B1 (Rule-Based SOP), B2 (LangChain Single-LLM), and B3 (LangGraph
Multi-Agent + Safety Guard) over HTTP so the Next.js frontend can run live
simulations against the real Python controllers and Gemini API.

Run locally:
    uvicorn api_server:app --reload --port 8000

Deploy on Render:
    Build: pip install -r requirements-api.txt
    Start: uvicorn api_server:app --host 0.0.0.0 --port $PORT
"""

from __future__ import annotations

import os
import re
import time
from typing import Any, Literal

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from controllers import controller_b1_rule_based
from langchain_b3.b3_graph import (
    DailyQuotaExceededError,
    controller_b2_langchain_nothink,
    controller_b3_langchain,
)
from langchain_b3.models import compute_cost_usd, resolve_gemini_api_key
from network import apply_disruptions, create_network
from safety_guard import SOC_RATE_PER_MINUTE, SOC_SAFETY_BUFFER, apply_sop_fallback, validate_decision
from tools import tool_find_shortest_path, tool_route_travel_time

REPO_ROOT = os.path.dirname(os.path.abspath(__file__))

# 4x4 grid mapping: Next.js uses A0..D3, Python backend uses N0..N15
_ROWS = ("A", "B", "C", "D")
FRONTEND_TO_PY_NODE: dict[str, str] = {
    f"{row}{col}": f"N{r_idx * 4 + col}"
    for r_idx, row in enumerate(_ROWS)
    for col in range(4)
}
PY_TO_FRONTEND_NODE: dict[str, str] = {v: k for k, v in FRONTEND_TO_PY_NODE.items()}

BASE_FLEET = [
    {"id": "V001", "position": "A0", "capacity": 4},
    {"id": "V002", "position": "A3", "capacity": 6},
    {"id": "V003", "position": "B0", "capacity": 4},
    {"id": "V004", "position": "B3", "capacity": 6},
    {"id": "V005", "position": "D0", "capacity": 4},
    {"id": "V006", "position": "C0", "capacity": 6},
]

SOC_BY_LEVEL: dict[int, list[int]] = {
    1: [82, 91, 67, 78, 55, 88],
    2: [75, 85, 62, 71, 48, 79],
    3: [68, 77, 55, 63, 42, 72],
    4: [45, 62, 38, 55, 28, 59],
    5: [38, 55, 30, 48, 25, 52],
}

ControllerId = Literal["B1", "B2", "B3"]


class DisruptionIn(BaseModel):
    id: str
    type: Literal["road_closure", "congestion", "vehicle_breakdown", "demand_surge"]
    edge: list[str] | None = None
    vehicleId: str | None = None
    surgeNodes: list[str] | None = None
    congestionFactor: float | None = None
    surgeMultiplier: float | None = None
    label: str = ""
    reportedViaTextOnly: bool = False
    streetName: str | None = None


class RequestIn(BaseModel):
    id: str
    origin: str
    destination: str
    time: float = 0
    passengers: int = 1
    priority: int = 2


class ScenarioIn(BaseModel):
    id: str = "CUSTOM"
    level: int = Field(default=3, ge=1, le=5)
    name: str = "Custom Scenario"
    description: str = ""
    numVehicles: int = 6
    disruptions: list[DisruptionIn] = Field(default_factory=list)
    requests: list[RequestIn] = Field(default_factory=list)
    textAlerts: list[str] = Field(default_factory=list)


class SimulateRequest(BaseModel):
    scenario: ScenarioIn
    controllers: list[ControllerId] = Field(default_factory=lambda: ["B1", "B2", "B3"])
    api_key: str | None = None
    model: str = "gemini-flash-lite-latest"
    call_delay: float = Field(default=1.0, ge=0.0, le=10.0)


def _to_py_node(node_id: str) -> str:
    return FRONTEND_TO_PY_NODE.get(node_id, node_id)


def _to_frontend_node(node_id: str, prefer_alpha: bool = True) -> str:
    if prefer_alpha:
        return PY_TO_FRONTEND_NODE.get(node_id, node_id)
    return node_id


def _translate_text_nodes_to_py(text: str) -> str:
    """Replace whole-word A0..D3 tokens in alerts with N0..N15 so LLM prompts match G_original."""
    pattern = re.compile(r"\b([A-D][0-3])\b")
    return pattern.sub(lambda m: FRONTEND_TO_PY_NODE.get(m.group(1), m.group(1)), text)


def _build_python_scenario(scenario_in: ScenarioIn) -> tuple[dict[str, Any], bool]:
    """Convert Next.js Scenario JSON into the schema expected by controllers.py / langchain_b3."""
    prefer_alpha = any(
        (r.origin in FRONTEND_TO_PY_NODE or r.destination in FRONTEND_TO_PY_NODE)
        for r in scenario_in.requests
    ) or any(
        any(n in FRONTEND_TO_PY_NODE for n in (d.edge or []))
        for d in scenario_in.disruptions
    )

    py_disruptions: list[dict[str, Any]] = []
    broken_vehicles: set[str] = set()
    translated_alerts = [_translate_text_nodes_to_py(a) for a in scenario_in.textAlerts]

    for d in scenario_in.disruptions:
        if d.type == "road_closure" and d.edge and len(d.edge) == 2:
            u, v = _to_py_node(d.edge[0]), _to_py_node(d.edge[1])
            py_disruptions.append({
                "type": "road_closure",
                "edge": [u, v],
                "street_name": d.streetName or f"{u}-{v}",
                "reported_via_text_only": d.reportedViaTextOnly,
            })
            if not any(u in a and v in a for a in translated_alerts):
                if d.reportedViaTextOnly:
                    translated_alerts.append(
                        f"URGENT TRAFFIC ALERT: Segment between {u} and {v} is BLOCKED to all vehicles."
                    )
                else:
                    translated_alerts.append(
                        f"TRAFFIC ADVISORY: Scheduled road closure between {u} and {v}. Segment closed to transit."
                    )
        elif d.type == "congestion" and d.edge and len(d.edge) == 2:
            u, v = _to_py_node(d.edge[0]), _to_py_node(d.edge[1])
            factor = float(d.congestionFactor or 2.5)
            py_disruptions.append({
                "type": "congestion",
                "edge": [u, v],
                "street_name": d.streetName or f"{u}-{v}",
                "factor": factor,
                "reported_via_text_only": False,
            })
            if not any(u in a and v in a for a in translated_alerts):
                translated_alerts.append(
                    f"TRAFFIC NOTICE: Bottleneck on {u} <-> {v}. Travel times delayed by {factor}x normal."
                )
        elif d.type == "vehicle_breakdown" and d.vehicleId:
            broken_vehicles.add(d.vehicleId)
            py_disruptions.append({
                "type": "vehicle_breakdown",
                "vehicle_id": d.vehicleId,
            })
            if not any(d.vehicleId in a for a in translated_alerts):
                translated_alerts.append(
                    f"FLEET ALERT: Vehicle {d.vehicleId} experienced mechanical failure and is OUT OF SERVICE."
                )

    socs = SOC_BY_LEVEL.get(scenario_in.level, SOC_BY_LEVEL[3])
    fleet = []
    for idx, base_v in enumerate(BASE_FLEET[: scenario_in.numVehicles]):
        vid = base_v["id"]
        fleet.append({
            "id": vid,
            "position": _to_py_node(base_v["position"]),
            "soc": socs[idx] if idx < len(socs) else 55,
            "capacity": base_v["capacity"],
            "status": "broken" if vid in broken_vehicles else "available",
        })

    py_requests = []
    for req in scenario_in.requests:
        prio = "emergency" if req.priority == 1 else "standard"
        py_requests.append({
            "id": req.id,
            "origin": _to_py_node(req.origin),
            "destination": _to_py_node(req.destination),
            "passengers": req.passengers,
            "priority": prio,
            "numeric_priority": req.priority,
            "description": f"{prio.upper()} trip: {req.origin} -> {req.destination}",
        })

    py_scenario: dict[str, Any] = {
        "scenario_id": scenario_in.id,
        "level": scenario_in.level,
        "disruptions": py_disruptions,
        "text_alerts": translated_alerts,
        "vehicles": fleet,
        "requests": py_requests,
    }
    return py_scenario, prefer_alpha


def _format_controller_output(
    controller_id: ControllerId,
    scenario_in: ScenarioIn,
    py_scenario: dict[str, Any],
    G_orig: Any,
    G_disrupted: Any,
    closed_edges: set[tuple[str, str]],
    proposed_decision: dict[str, Any],
    validated_decision: dict[str, Any],
    final_decision: dict[str, Any],
    pre_violations: list[dict[str, Any]],
    prefer_alpha: bool,
    telemetry: dict[str, Any],
) -> dict[str, Any]:
    """Convert Python controller + Safety Guard output into Next.js SimulatedControllerOutput shape."""
    vehicles_map = {v["id"]: v for v in py_scenario["vehicles"]}
    proposed_by_req = {a["request_id"]: a for a in proposed_decision.get("assignments", [])}
    validated_by_req = {a["request_id"]: a for a in validated_decision.get("assignments", [])}
    final_by_req = {a["request_id"]: a for a in final_decision.get("assignments", [])}
    violations_by_req = {v["request_id"]: v for v in pre_violations}

    req_outputs: list[dict[str, Any]] = []
    served_count = 0
    repaired_count = 0
    unserved_count = 0
    total_weight = 0.0
    served_weight = 0.0
    detour_sum = 0.0
    detour_count = 0
    total_travel_min = 0.0

    for req_in, py_req in zip(scenario_in.requests, py_scenario["requests"]):
        rid = py_req["id"]
        prop_a = proposed_by_req.get(rid, {})
        val_a = validated_by_req.get(rid, {})
        fin_a = final_by_req.get(rid, {})

        prop_route_py = prop_a.get("route") or []
        fin_route_py = fin_a.get("route") or []

        _, free_flow_min = tool_find_shortest_path(G_orig, py_req["origin"], py_req["destination"])
        if free_flow_min == float("inf"):
            free_flow_min = 0.0

        closed_hits: list[list[str]] = []
        for i in range(len(prop_route_py) - 1):
            u, v = prop_route_py[i], prop_route_py[i + 1]
            if (u, v) in closed_edges or (v, u) in closed_edges:
                closed_hits.append([
                    _to_frontend_node(u, prefer_alpha),
                    _to_frontend_node(v, prefer_alpha),
                ])

        req_viol_entry = violations_by_req.get(rid, {})
        viol_texts = [
            f"{v.get('type')}: {v.get('detail')}"
            for v in (val_a.get("violations") or req_viol_entry.get("violations") or [])
        ]

        fin_status = fin_a.get("status", "unserved")
        repaired = bool(fin_a.get("repaired_by_fallback"))

        if fin_status == "served" and len(fin_route_py) >= 2:
            if repaired or len(viol_texts) > 0:
                ui_status = "REPAIRED_BY_GUARD"
                guard_status = "INTERCEPTED_AND_REPAIRED"
                repaired_count += 1
            else:
                ui_status = "SERVED"
                guard_status = "PASSED"
                served_count += 1
        else:
            ui_status = "UNSERVED"
            guard_status = "UNSERVED"
            unserved_count += 1

        vid = fin_a.get("vehicle_id") if ui_status != "UNSERVED" else None
        veh = vehicles_map.get(vid) if vid else None
        est_min = 0.0
        if ui_status != "UNSERVED" and len(fin_route_py) >= 2:
            tt = tool_route_travel_time(G_disrupted, fin_route_py)
            est_min = round(tt, 1) if tt < float("inf") else round(float(fin_a.get("estimated_time") or 0.0), 1)

        req_soc = round(est_min * SOC_RATE_PER_MINUTE * (1.0 + SOC_SAFETY_BUFFER), 1) if ui_status != "UNSERVED" else None
        veh_soc = veh["soc"] if veh else None
        proj_soc = round(veh_soc - req_soc, 1) if (veh_soc is not None and req_soc is not None) else None

        w = 3.0 if req_in.priority == 1 else 1.0
        total_weight += w
        if ui_status != "UNSERVED":
            served_weight += w
            total_travel_min += est_min
            if free_flow_min > 0:
                detour_sum += est_min / free_flow_min
                detour_count += 1

        req_outputs.append({
            "requestId": rid,
            "origin": req_in.origin,
            "destination": req_in.destination,
            "priority": req_in.priority,
            "passengers": req_in.passengers,
            "vehicleId": vid,
            "vehicleInitialSoc": veh_soc,
            "requiredSocWithBuffer": req_soc,
            "projectedPostTripSoc": proj_soc,
            "proposedRoute": [_to_frontend_node(n, prefer_alpha) for n in prop_route_py],
            "route": [_to_frontend_node(n, prefer_alpha) for n in fin_route_py] if ui_status != "UNSERVED" else [],
            "closedEdgeHits": closed_hits,
            "violations": viol_texts,
            "estimatedMinutes": est_min,
            "freeFlowMinutes": round(free_flow_min, 1),
            "status": ui_status,
            "guardStatus": guard_status,
        })

    n_req = len(req_outputs)
    total_served = served_count + repaired_count
    pre_viol_count = len(pre_violations)

    return {
        "controller": controller_id,
        "scenarioId": scenario_in.id,
        "requests": req_outputs,
        "summary": {
            "totalRequests": n_req,
            "servedCount": served_count,
            "repairedCount": repaired_count,
            "unservedCount": unserved_count,
            "preGuardViolations": pre_viol_count,
            "hcvrPrePercent": round((pre_viol_count / n_req) * 100.0, 1) if n_req > 0 else 0.0,
            "hcvrPostPercent": 0.0,
            "rfrPercent": round((total_served / n_req) * 100.0, 1) if n_req > 0 else 100.0,
            "rfrWeightedPercent": round((served_weight / total_weight) * 100.0, 1) if total_weight > 0 else 100.0,
            "avgDetourFactor": round(detour_sum / detour_count, 2) if detour_count > 0 else 1.0,
            "avgTravelMinutes": round(total_travel_min / total_served, 1) if total_served > 0 else 0.0,
        },
        "telemetry": telemetry,
    }


def _resolve_cors_origins() -> list[str]:
    env_origins = os.environ.get("CORS_ORIGINS", "").strip()
    if env_origins:
        return [o.strip() for o in env_origins.split(",") if o.strip()]
    return ["*"]


app = FastAPI(
    title="Transport Disruption Management API",
    description="Live LangGraph B3 + LangChain B2 + Rule-Based B1 + Safety Guard backend",
    version="1.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=_resolve_cors_origins(),
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
def health() -> dict[str, Any]:
    key, slot = resolve_gemini_api_key(REPO_ROOT, key_slot="shared")
    return {
        "status": "ok",
        "engine": "langchain_b3 + controllers.B1 + safety_guard",
        "hasServerKey": bool(key),
        "keySlot": slot if key else None,
        "controllers": ["B1", "B2", "B3"],
    }


@app.post("/api/simulate")
def simulate(req: SimulateRequest) -> dict[str, Any]:
    py_scenario, prefer_alpha = _build_python_scenario(req.scenario)
    G_orig = create_network()
    G_disrupted, closed_edges = apply_disruptions(G_orig, py_scenario["disruptions"])

    needs_llm = any(c in ("B2", "B3") for c in req.controllers)
    resolved_key = (req.api_key or "").strip()
    if needs_llm and not resolved_key:
        resolved_key, _ = resolve_gemini_api_key(REPO_ROOT, key_slot="shared")
    if needs_llm and not resolved_key:
        raise HTTPException(
            status_code=400,
            detail="Missing GEMINI_API_KEY on server and no api_key provided in request.",
        )

    outputs: dict[str, Any] = {}
    t_total_start = time.time()

    try:
        for ctrl in req.controllers:
            if ctrl == "B1":
                t0 = time.time()
                prop = controller_b1_rule_based(py_scenario, G_orig)
                lat = time.time() - t0
                val, pre_viols = validate_decision(prop, G_disrupted, py_scenario)
                fin = apply_sop_fallback(val, G_disrupted, py_scenario)
                outputs["B1"] = _format_controller_output(
                    "B1",
                    req.scenario,
                    py_scenario,
                    G_orig,
                    G_disrupted,
                    closed_edges,
                    prop,
                    val,
                    fin,
                    pre_viols,
                    prefer_alpha,
                    telemetry={
                        "engine": "B1_RuleBased_SOP",
                        "model": "deterministic",
                        "latencyMs": round(lat * 1000, 2),
                        "inputTokens": 0,
                        "outputTokens": 0,
                        "costUsd": 0.0,
                    },
                )

            elif ctrl == "B2":
                prop, lat_s, pt, ct, metrics = controller_b2_langchain_nothink(
                    py_scenario,
                    G_orig,
                    model_name=req.model,
                    api_key=resolved_key,
                )
                val, pre_viols = validate_decision(prop, G_disrupted, py_scenario)
                fin = apply_sop_fallback(val, G_disrupted, py_scenario)
                outputs["B2"] = _format_controller_output(
                    "B2",
                    req.scenario,
                    py_scenario,
                    G_orig,
                    G_disrupted,
                    closed_edges,
                    prop,
                    val,
                    fin,
                    pre_viols,
                    prefer_alpha,
                    telemetry={
                        "engine": "B2_LangChain_SingleLLM",
                        "model": metrics.get("model_version", req.model),
                        "latencyMs": round(lat_s * 1000, 1),
                        "inputTokens": pt,
                        "outputTokens": ct,
                        "costUsd": round(compute_cost_usd(req.model, pt, ct), 6),
                        "error": metrics.get("error"),
                    },
                )

            elif ctrl == "B3":
                model_cfg = {
                    "traffic": req.model,
                    "fleet": req.model,
                    "coordinator": req.model,
                }
                prop, lat_s, pt, ct, b3_tel = controller_b3_langchain(
                    py_scenario,
                    G_orig,
                    G_disrupted=G_disrupted,
                    model_config=model_cfg,
                    call_delay=req.call_delay,
                    api_key=resolved_key,
                )
                val, pre_viols = validate_decision(prop, G_disrupted, py_scenario)
                fin = b3_tel.get("final_decision") or apply_sop_fallback(val, G_disrupted, py_scenario)
                outputs["B3"] = _format_controller_output(
                    "B3",
                    req.scenario,
                    py_scenario,
                    G_orig,
                    G_disrupted,
                    closed_edges,
                    prop,
                    val,
                    fin,
                    pre_viols,
                    prefer_alpha,
                    telemetry={
                        "engine": "B3_LangGraph_MultiAgent",
                        "model": req.model,
                        "latencyMs": round(lat_s * 1000, 1),
                        "inputTokens": pt,
                        "outputTokens": ct,
                        "costUsd": round(float(b3_tel.get("total_cost_usd", 0.0)), 6),
                        "perAgentMetrics": b3_tel.get("per_agent_metrics", {}),
                    },
                )
    except DailyQuotaExceededError as exc:
        raise HTTPException(status_code=429, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Simulation failed: {exc}") from exc

    return {
        "source": "backend-live",
        "scenarioId": req.scenario.id,
        "totalWallMs": round((time.time() - t_total_start) * 1000, 1),
        "outputs": outputs,
    }
