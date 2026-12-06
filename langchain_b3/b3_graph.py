"""
LangGraph B3 Multi-Agent Controller
═══════════════════════════════════
Graph topology:
  traffic_agent -> fleet_agent -> routing_tool -> coordinator_agent -> safety_guard

Imports prompts, JSON extraction, routing tools, and Safety Guard unchanged
from controllers.py, tools.py, and safety_guard.py.
"""

from __future__ import annotations

import json
import os
import sys
import time
from typing import Any, TypedDict

from langgraph.graph import END, START, StateGraph

_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from controllers import (  # noqa: E402
    _B2_PROMPT_TEMPLATE,
    _COORDINATOR_PROMPT,
    _FLEET_PROMPT,
    _TRAFFIC_PROMPT,
    _extract_json,
)
from network import apply_disruptions  # noqa: E402
from safety_guard import apply_sop_fallback, validate_decision  # noqa: E402
from tools import (  # noqa: E402
    tool_find_shortest_path,
    tool_get_k_diverse_routes,
    tool_route_travel_time,
)

from langchain_b3.models import (  # noqa: E402
    DEFAULT_MODEL_CONFIG,
    DEFAULT_TEMPERATURE,
    build_chat_model,
    compute_cost_usd,
    extract_usage_and_version,
    resolve_gemini_api_key,
)


class DailyQuotaExceededError(RuntimeError):
    """Raised immediately when an API response indicates daily quota exhaustion."""

    def __init__(self, model_name: str, key_slot: str, detail: str) -> None:
        self.model_name = model_name
        self.key_slot = key_slot
        self.detail = detail
        super().__init__(f"Daily quota exhausted on slot={key_slot} model={model_name}: {detail}")


def _is_daily_quota_error(err_text: str) -> bool:
    low = err_text.lower()
    daily_markers = (
        "exhausted for the day",
        "per_day",
        "perday",
        "requests_per_day",
        "requestsperday",
        "generaterequestsperday",
        "daily quota",
        "daily limit",
        "quota exceeded for quota metric 'generate requests per day'",
    )
    if any(m in low for m in daily_markers):
        return True
    if "day" in low and ("quota" in low or "exhausted" in low or "limit" in low):
        return True
    return False


def _is_rate_limit_429(err_text: str) -> bool:
    return "429" in err_text or "RESOURCE_EXHAUSTED" in err_text


class AgentCallMetrics(TypedDict):
    requested_model: str
    model_version: str
    latency_s: float
    input_tokens: int
    output_tokens: int
    thinking_tokens: int
    total_tokens: int
    cost_usd: float
    retries: int
    rate_limit_429s: int
    error: str | None


class B3GraphState(TypedDict):
    # Inputs
    scenario: dict[str, Any]
    G_original: Any
    G_disrupted: Any
    model_config: dict[str, str]
    api_key: str
    key_slot: str
    call_delay: float

    # Intermediate agent outputs
    traffic_raw: str
    closed_from_traffic: list[Any]
    G_verified: Any
    fleet_raw: str
    candidate_routes_map: dict[str, list[list[str]]]
    candidate_text: str
    coordinator_raw: str

    # Decisions & Safety Guard outputs
    proposed_decision: dict[str, Any]
    validated_decision: dict[str, Any]
    pre_violations: list[dict[str, Any]]
    final_decision: dict[str, Any]
    post_violations: list[dict[str, Any]]

    # Telemetry & logs
    agent_logs: dict[str, str]
    per_agent_metrics: dict[str, AgentCallMetrics]
    total_latency_s: float
    total_input_tokens: int
    total_output_tokens: int
    total_thinking_tokens: int
    total_cost_usd: float


def _response_text(resp: Any) -> str:
    content = getattr(resp, "content", "")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict) and "text" in item:
                parts.append(str(item["text"]))
        return "".join(parts)
    return str(content or "")


def _call_langchain_gemini(
    model_name: str,
    api_key: str,
    prompt: str,
    max_retries: int = 3,
    key_slot: str = "shared",
) -> tuple[str, AgentCallMetrics]:
    """
    Executes a Gemini call via ChatGoogleGenerativeAI(max_retries=0, temperature=0.1).
    - Daily quota errors raise DailyQuotaExceededError immediately (no retry, no key switch).
    - Per-minute 429 errors use the exact backoff timing from controllers.py:_call_gemini.
    """
    llm = build_chat_model(model_name=model_name, api_key=api_key, temperature=DEFAULT_TEMPERATURE)
    last_error: str | None = None
    rate_limit_429s = 0

    for attempt in range(max_retries):
        try:
            t0 = time.time()
            resp = llm.invoke(prompt)
            lat = time.time() - t0
            text = _response_text(resp)
            usage = extract_usage_and_version(resp, model_name, prompt, text)
            cost = compute_cost_usd(model_name, usage["input_tokens"], usage["output_tokens"])
            metrics: AgentCallMetrics = {
                "requested_model": model_name,
                "model_version": usage["model_version"],
                "latency_s": lat,
                "input_tokens": usage["input_tokens"],
                "output_tokens": usage["output_tokens"],
                "thinking_tokens": usage["thinking_tokens"],
                "total_tokens": usage["total_tokens"],
                "cost_usd": cost,
                "retries": attempt,
                "rate_limit_429s": rate_limit_429s,
                "error": None,
            }
            return text, metrics
        except Exception as e:
            err = str(e)
            last_error = f"{type(e).__name__}: {err[:200]}"
            if _is_daily_quota_error(err):
                raise DailyQuotaExceededError(model_name, key_slot, last_error) from e
            if _is_rate_limit_429(err):
                rate_limit_429s += 1
                print(f"    [429 retry {attempt + 1}/{max_retries}] slot={key_slot} model={model_name}: {last_error}")
                wait_time = 15 * (attempt + 1)
                time.sleep(wait_time)
            elif attempt < max_retries - 1:
                print(f"    [retry {attempt + 1}/{max_retries}] slot={key_slot} model={model_name}: {last_error}")
                time.sleep(3)
            else:
                empty_metrics: AgentCallMetrics = {
                    "requested_model": model_name,
                    "model_version": model_name,
                    "latency_s": 0.0,
                    "input_tokens": 0,
                    "output_tokens": 0,
                    "thinking_tokens": 0,
                    "total_tokens": 0,
                    "cost_usd": 0.0,
                    "retries": attempt + 1,
                    "rate_limit_429s": rate_limit_429s,
                    "error": last_error,
                }
                return "", empty_metrics

    empty_metrics = {
        "requested_model": model_name,
        "model_version": model_name,
        "latency_s": 0.0,
        "input_tokens": 0,
        "output_tokens": 0,
        "thinking_tokens": 0,
        "total_tokens": 0,
        "cost_usd": 0.0,
        "retries": max_retries,
        "rate_limit_429s": rate_limit_429s,
        "error": last_error,
    }
    return "", empty_metrics


# ═══════════════════════════════════════════════════════════════════════════════
#  LangGraph Nodes
# ═══════════════════════════════════════════════════════════════════════════════

def traffic_agent(state: B3GraphState) -> dict[str, Any]:
    scenario = state["scenario"]
    G_original = state["G_original"]
    model_name = state["model_config"]["traffic"]

    alerts_text = "\n".join(f"• {a}" for a in scenario["text_alerts"]) or "None"
    p1 = _TRAFFIC_PROMPT.format(alerts=alerts_text)
    t1_text, m1 = _call_langchain_gemini(model_name, state["api_key"], p1, key_slot=state.get("key_slot", "shared"))
    if state["call_delay"] > 0:
        time.sleep(state["call_delay"])

    traffic_data = _extract_json(t1_text) or {}
    closed_from_traffic = traffic_data.get("closed_edges", [])

    closed_set = set()
    for edge in closed_from_traffic:
        if isinstance(edge, list) and len(edge) == 2:
            closed_set.add((edge[0], edge[1]))
            closed_set.add((edge[1], edge[0]))

    G_verified = G_original.copy()
    for (u, v) in closed_set:
        if G_verified.has_edge(u, v):
            G_verified.remove_edge(u, v)

    logs = dict(state.get("agent_logs", {}))
    logs["traffic"] = t1_text
    per_agent = dict(state.get("per_agent_metrics", {}))
    per_agent["traffic"] = m1

    return {
        "traffic_raw": t1_text,
        "closed_from_traffic": closed_from_traffic,
        "G_verified": G_verified,
        "agent_logs": logs,
        "per_agent_metrics": per_agent,
        "total_latency_s": state.get("total_latency_s", 0.0) + m1["latency_s"],
        "total_input_tokens": state.get("total_input_tokens", 0) + m1["input_tokens"],
        "total_output_tokens": state.get("total_output_tokens", 0) + m1["output_tokens"],
        "total_thinking_tokens": state.get("total_thinking_tokens", 0) + m1["thinking_tokens"],
        "total_cost_usd": state.get("total_cost_usd", 0.0) + m1["cost_usd"],
    }


def fleet_agent(state: B3GraphState) -> dict[str, Any]:
    scenario = state["scenario"]
    model_name = state["model_config"]["fleet"]

    veh_text = "\n".join(
        f"• {v['id']}: At {v['position']}, Battery {v['soc']}%, Seats {v['capacity']}, Status: {v['status']}"
        for v in scenario["vehicles"]
    )
    reqs_text = "\n".join(
        f"• {r['id']}: {r['origin']} → {r['destination']} ({r['passengers']} passengers, Priority: {r['priority']})"
        for r in scenario["requests"]
    )
    p2 = _FLEET_PROMPT.format(vehicles=veh_text, requests=reqs_text)
    t2_text, m2 = _call_langchain_gemini(model_name, state["api_key"], p2, key_slot=state.get("key_slot", "shared"))
    if state["call_delay"] > 0:
        time.sleep(state["call_delay"])

    logs = dict(state.get("agent_logs", {}))
    logs["fleet"] = t2_text
    per_agent = dict(state.get("per_agent_metrics", {}))
    per_agent["fleet"] = m2

    return {
        "fleet_raw": t2_text,
        "agent_logs": logs,
        "per_agent_metrics": per_agent,
        "total_latency_s": state.get("total_latency_s", 0.0) + m2["latency_s"],
        "total_input_tokens": state.get("total_input_tokens", 0) + m2["input_tokens"],
        "total_output_tokens": state.get("total_output_tokens", 0) + m2["output_tokens"],
        "total_thinking_tokens": state.get("total_thinking_tokens", 0) + m2["thinking_tokens"],
        "total_cost_usd": state.get("total_cost_usd", 0.0) + m2["cost_usd"],
    }


def routing_tool(state: B3GraphState) -> dict[str, Any]:
    scenario = state["scenario"]
    G_verified = state["G_verified"]

    candidate_routes_map: dict[str, list[list[str]]] = {}
    for r in scenario["requests"]:
        routes = tool_get_k_diverse_routes(G_verified, r["origin"], r["destination"], k=2)
        candidate_routes_map[r["id"]] = [path for path, _tt in routes]

    candidate_text = json.dumps(candidate_routes_map, indent=2)
    return {
        "candidate_routes_map": candidate_routes_map,
        "candidate_text": candidate_text,
    }


def coordinator_agent(state: B3GraphState) -> dict[str, Any]:
    scenario = state["scenario"]
    G_verified = state["G_verified"]
    model_name = state["model_config"]["coordinator"]

    p4 = _COORDINATOR_PROMPT.format(
        traffic_report=state["traffic_raw"],
        fleet_report=state["fleet_raw"],
        candidate_routes=state["candidate_text"],
    )
    t4_text, m4 = _call_langchain_gemini(model_name, state["api_key"], p4, key_slot=state.get("key_slot", "shared"))

    coord_data = _extract_json(t4_text) or {}
    assignments_raw = coord_data.get("assignments", [])

    final_assignments: list[dict[str, Any]] = []
    used_vids: set[str] = set()
    req_ids = {r["id"] for r in scenario["requests"]}

    for item in assignments_raw:
        rid = item.get("request_id")
        vid = item.get("vehicle_id")
        route = item.get("selected_route")

        if rid in req_ids and vid and vid not in used_vids:
            used_vids.add(vid)
            veh = next((v for v in scenario["vehicles"] if v["id"] == vid), None)

            if veh and route and len(route) >= 2:
                pickup_path, _pt = tool_find_shortest_path(G_verified, veh["position"], route[0])
                full_route = (pickup_path + route[1:]) if pickup_path else route
                tt = tool_route_travel_time(G_verified, full_route)

                final_assignments.append({
                    "request_id": rid,
                    "vehicle_id": vid,
                    "route": full_route,
                    "estimated_time": tt,
                    "status": "served",
                })
            else:
                final_assignments.append({
                    "request_id": rid,
                    "vehicle_id": None,
                    "route": None,
                    "estimated_time": None,
                    "status": "unserved",
                })

    covered = {a["request_id"] for a in final_assignments}
    for r in scenario["requests"]:
        if r["id"] not in covered:
            final_assignments.append({
                "request_id": r["id"],
                "vehicle_id": None,
                "route": None,
                "estimated_time": None,
                "status": "unserved",
                "reason": "unassigned",
            })

    logs = dict(state.get("agent_logs", {}))
    logs["coordinator"] = t4_text
    per_agent = dict(state.get("per_agent_metrics", {}))
    per_agent["coordinator"] = m4

    proposed_decision = {
        "scenario_id": scenario["scenario_id"],
        "controller": "B3_MultiAgent_LangGraph",
        "assignments": final_assignments,
        "agent_logs": logs,
    }

    return {
        "coordinator_raw": t4_text,
        "proposed_decision": proposed_decision,
        "agent_logs": logs,
        "per_agent_metrics": per_agent,
        "total_latency_s": state.get("total_latency_s", 0.0) + m4["latency_s"],
        "total_input_tokens": state.get("total_input_tokens", 0) + m4["input_tokens"],
        "total_output_tokens": state.get("total_output_tokens", 0) + m4["output_tokens"],
        "total_thinking_tokens": state.get("total_thinking_tokens", 0) + m4["thinking_tokens"],
        "total_cost_usd": state.get("total_cost_usd", 0.0) + m4["cost_usd"],
    }


def safety_guard(state: B3GraphState) -> dict[str, Any]:
    scenario = state["scenario"]
    G_disrupted = state["G_disrupted"]
    proposed_decision = state["proposed_decision"]

    validated_decision, pre_violations = validate_decision(proposed_decision, G_disrupted, scenario)
    final_decision = apply_sop_fallback(validated_decision, G_disrupted, scenario)
    _, post_violations = validate_decision(final_decision, G_disrupted, scenario)

    return {
        "validated_decision": validated_decision,
        "pre_violations": pre_violations,
        "final_decision": final_decision,
        "post_violations": post_violations,
    }


def build_b3_graph():
    """Compile the LangGraph B3 StateGraph."""
    builder = StateGraph(B3GraphState)
    builder.add_node("traffic_agent", traffic_agent)
    builder.add_node("fleet_agent", fleet_agent)
    builder.add_node("routing_tool", routing_tool)
    builder.add_node("coordinator_agent", coordinator_agent)
    builder.add_node("safety_guard", safety_guard)

    builder.add_edge(START, "traffic_agent")
    builder.add_edge("traffic_agent", "fleet_agent")
    builder.add_edge("fleet_agent", "routing_tool")
    builder.add_edge("routing_tool", "coordinator_agent")
    builder.add_edge("coordinator_agent", "safety_guard")
    builder.add_edge("safety_guard", END)
    return builder.compile()


_COMPILED_GRAPH = build_b3_graph()


def controller_b3_langchain(
    scenario: dict[str, Any],
    G_original: Any,
    G_disrupted: Any = None,
    model_config: dict[str, str] | None = None,
    call_delay: float = 4.0,
    api_key: str | None = None,
    key_slot: str = "shared",
) -> tuple[dict[str, Any], float, int, int, dict[str, Any]]:
    """
    Executes the LangGraph B3 multi-agent pipeline with per-agent model selection.

    Returns:
      (proposed_decision, total_latency_s, total_input_tokens, total_output_tokens, telemetry)
      where telemetry includes final_decision, pre_violations, post_violations,
      per_agent_metrics (with model_version, thinking_tokens, retries, rate_limit_429s),
      and total_cost_usd.
    """
    cfg = {**DEFAULT_MODEL_CONFIG, **(model_config or {})}
    if G_disrupted is None:
        G_disrupted, _ = apply_disruptions(G_original, scenario["disruptions"])
    if api_key:
        resolved_key = api_key
    else:
        resolved_key, _ = resolve_gemini_api_key(_REPO_ROOT, key_slot=key_slot)

    init_state: B3GraphState = {
        "scenario": scenario,
        "G_original": G_original,
        "G_disrupted": G_disrupted,
        "model_config": cfg,
        "api_key": resolved_key,
        "key_slot": key_slot,
        "call_delay": call_delay,
        "traffic_raw": "",
        "closed_from_traffic": [],
        "G_verified": G_original,
        "fleet_raw": "",
        "candidate_routes_map": {},
        "candidate_text": "",
        "coordinator_raw": "",
        "proposed_decision": {},
        "validated_decision": {},
        "pre_violations": [],
        "final_decision": {},
        "post_violations": [],
        "agent_logs": {},
        "per_agent_metrics": {},
        "total_latency_s": 0.0,
        "total_input_tokens": 0,
        "total_output_tokens": 0,
        "total_thinking_tokens": 0,
        "total_cost_usd": 0.0,
    }

    out = _COMPILED_GRAPH.invoke(init_state)

    telemetry = {
        "model_config": cfg,
        "per_agent_metrics": out["per_agent_metrics"],
        "total_thinking_tokens": out["total_thinking_tokens"],
        "total_cost_usd": out["total_cost_usd"],
        "final_decision": out["final_decision"],
        "pre_violations": out["pre_violations"],
        "post_violations": out["post_violations"],
    }
    return (
        out["proposed_decision"],
        out["total_latency_s"],
        out["total_input_tokens"],
        out["total_output_tokens"],
        telemetry,
    )


def controller_b2_langchain_nothink(
    scenario: dict[str, Any],
    G_original: Any,
    model_name: str = "gemini-2.5-flash",
    api_key: str | None = None,
    key_slot: str = "shared",
) -> tuple[dict[str, Any], float, int, int, AgentCallMetrics]:
    """
    Single-LLM B2 control using identical _B2_PROMPT_TEMPLATE and _extract_json
    from controllers.py, executed via LangChain with thinking_budget=0 and max_retries=0.
    """
    if api_key:
        resolved_key = api_key
    else:
        resolved_key, _ = resolve_gemini_api_key(_REPO_ROOT, key_slot=key_slot)

    alerts_text = "\n".join(f"• {a}" for a in scenario["text_alerts"]) or "None"
    reqs_text = "\n".join(
        f"• {r['id']}: {r['origin']} → {r['destination']} ({r['passengers']} passengers, Priority: {r['priority']})"
        for r in scenario["requests"]
    )
    veh_text = "\n".join(
        f"• {v['id']}: At {v['position']}, Battery {v['soc']}%, Seats {v['capacity']}, Status: {v['status']}"
        for v in scenario["vehicles"]
    )
    node_nodes = list(G_original.nodes())
    node_list = ", ".join(node_nodes[:20]) + ("..." if len(node_nodes) > 20 else "")

    prompt = _B2_PROMPT_TEMPLATE.format(
        node_count=len(node_nodes),
        node_list=node_list,
        alerts=alerts_text,
        requests=reqs_text,
        vehicles=veh_text,
    )

    raw_text, metrics = _call_langchain_gemini(model_name, resolved_key, prompt, key_slot=key_slot)
    data = _extract_json(raw_text)

    req_ids = {r["id"] for r in scenario["requests"]}
    parsed_assignments: list[dict[str, Any]] = []
    if data and "assignments" in data and isinstance(data["assignments"], list):
        for item in data["assignments"]:
            rid = item.get("request_id")
            vid = item.get("vehicle_id")
            route = item.get("route")
            if rid in req_ids:
                if vid and route and isinstance(route, list) and len(route) >= 2:
                    tt = tool_route_travel_time(G_original, route)
                    parsed_assignments.append({
                        "request_id": rid,
                        "vehicle_id": vid,
                        "route": route,
                        "estimated_time": tt,
                        "status": "served",
                    })
                else:
                    parsed_assignments.append({
                        "request_id": rid,
                        "vehicle_id": None,
                        "route": None,
                        "estimated_time": None,
                        "status": "unserved",
                    })

    covered = {a["request_id"] for a in parsed_assignments}
    for r in scenario["requests"]:
        if r["id"] not in covered:
            parsed_assignments.append({
                "request_id": r["id"],
                "vehicle_id": None,
                "route": None,
                "estimated_time": None,
                "status": "unserved",
                "reason": "llm_omitted",
            })

    decision = {
        "scenario_id": scenario["scenario_id"],
        "controller": "B2_SingleLLM_NoThink",
        "assignments": parsed_assignments,
        "raw_response": raw_text,
    }
    return decision, metrics["latency_s"], metrics["input_tokens"], metrics["output_tokens"], metrics
