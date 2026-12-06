#!/usr/bin/env python3
"""
Standalone Benchmark Runner for LangGraph B3 & B2 Controls
══════════════════════════════════════════════════════════
Writes outputs strictly to langchain_b3/results/ (never touches results/raw_logs.json).
Imports compute_scenario_metrics and aggregate_results from run_benchmark.py unchanged.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from typing import Any

import numpy as np
from google import genai

_THIS_DIR = os.path.dirname(os.path.abspath(__file__))
_REPO_ROOT = os.path.dirname(_THIS_DIR)
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from controllers import controller_b2_single_llm, controller_b3_multi_agent  # noqa: E402
from network import apply_disruptions, create_network  # noqa: E402
from run_benchmark import aggregate_results, compute_scenario_metrics  # noqa: E402
from safety_guard import apply_sop_fallback, validate_decision  # noqa: E402
from scenarios import generate_scenarios  # noqa: E402

from langchain_b3.b3_graph import controller_b3_langchain  # noqa: E402
from langchain_b3.models import (  # noqa: E402
    DEFAULT_MODEL_CONFIG,
    compute_cost_usd,
    resolve_gemini_api_key,
)

DEFAULT_OUT_DIR = os.path.join(_THIS_DIR, "results")

# Experiment matrix
EXPERIMENT_CONFIGS: list[dict[str, Any]] = [
    {
        "name": "b2_default",
        "kind": "b2",
        "model": "gemini-flash-lite-latest",
        "label": "B2 Single-LLM (gemini-flash-lite-latest)",
    },
    {
        "name": "b2_flash25",
        "kind": "b2",
        "model": "gemini-2.5-flash",
        "label": "B2 Single-LLM (gemini-2.5-flash)",
    },
    {
        "name": "lc_b3_default_run1",
        "kind": "lc_b3",
        "model_config": dict(DEFAULT_MODEL_CONFIG),
        "label": "LangGraph B3 Default Run 1 (flash-lite × 3)",
    },
    {
        "name": "lc_b3_default_run2",
        "kind": "lc_b3",
        "model_config": dict(DEFAULT_MODEL_CONFIG),
        "label": "LangGraph B3 Default Run 2 (flash-lite × 3)",
    },
    {
        "name": "lc_b3_strong_coordinator",
        "kind": "lc_b3",
        "model_config": {
            "traffic": "gemini-flash-lite-latest",
            "fleet": "gemini-flash-lite-latest",
            "coordinator": "gemini-2.5-flash",
        },
        "label": "LangGraph B3 Mixed M1 (coordinator=gemini-2.5-flash)",
    },
    {
        "name": "lc_b3_strong_fleet_coord",
        "kind": "lc_b3",
        "model_config": {
            "traffic": "gemini-flash-lite-latest",
            "fleet": "gemini-2.5-flash",
            "coordinator": "gemini-2.5-flash",
        },
        "label": "LangGraph B3 Mixed M2 (fleet+coord=gemini-2.5-flash)",
    },
]


def _estimate_matrix(experiments: list[dict[str, Any]], n_scenarios: int) -> None:
    print(f"Scenarios: {n_scenarios} across L1-L5")
    total_calls = 0
    for exp in experiments:
        calls = n_scenarios * (1 if exp["kind"] == "b2" else 3)
        total_calls += calls
        detail = exp.get("model") or exp.get("model_config")
        print(f"  - {exp['name']}: {calls} LLM calls | {detail}")
    print(f"Total LLM calls: {total_calls}")


def _score_run(
    proposed_decision: dict[str, Any],
    final_decision: dict[str, Any],
    pre_violations: list[dict[str, Any]],
    post_violations: list[dict[str, Any]],
    scenario: dict[str, Any],
    G_original: Any,
    G_disrupted: Any,
    latency_s: float,
    input_tokens: int,
    output_tokens: int,
    cost_usd: float,
    thinking_tokens: int = 0,
    per_agent_metrics: dict[str, Any] | None = None,
) -> dict[str, Any]:
    m = compute_scenario_metrics(
        final_decision,
        pre_violations,
        scenario,
        G_original,
        G_disrupted,
        latency_s,
        input_tokens,
        output_tokens,
        post_violations=post_violations,
        proposed_decision=proposed_decision,
    )
    m["cost_usd"] = cost_usd
    m["thinking_tokens"] = thinking_tokens
    if per_agent_metrics is not None:
        m["per_agent_metrics"] = per_agent_metrics
    return m


def _save_report(
    out_dir: str,
    experiments: list[dict[str, Any]],
    agg_by_exp: dict[str, dict[int, dict[str, Any]]],
    raw_logs: list[dict[str, Any]],
) -> None:
    os.makedirs(out_dir, exist_ok=True)
    lines = [
        "# LangGraph B3 & Control Benchmark Results",
        "",
        "Generated strictly in `langchain_b3/results/` without modifying `results/raw_logs.json`.",
        "Thinking budget for `gemini-2.5-flash` is set to `0` (`thinking_tokens` logged separately).",
        "",
        "## Priority-Weighted Fulfillment Rate (RFR_w %)",
        "",
        "| Experiment | L1 | L2 | L3 | L4 | L5 |",
        "| :--- | :---: | :---: | :---: | :---: | :---: |",
    ]
    for exp in experiments:
        name = exp["name"]
        row = f"| {exp['label']} |"
        for lv in range(1, 6):
            stat = agg_by_exp[name][lv]["rfr_weighted"]
            row += f" {stat['mean']:.1f} ± {stat['std']:.1f} |"
        lines.append(row)

    lines += [
        "",
        "## Pre-Guard vs Post-Guard HCVR (%)",
        "",
        "| Experiment | L1 pre | L2 pre | L3 pre | L4 pre | L5 pre | Max Post-Guard |",
        "| :--- | :---: | :---: | :---: | :---: | :---: | :---: |",
    ]
    for exp in experiments:
        name = exp["name"]
        row = f"| {exp['label']} |"
        max_post = 0.0
        for lv in range(1, 6):
            stat = agg_by_exp[name][lv]["hcvr_pre"]
            post_stat = agg_by_exp[name][lv]["hcvr_post"]
            max_post = max(max_post, post_stat["mean"])
            row += f" {stat['mean']:.1f} ± {stat['std']:.1f} |"
        row += f" {max_post:.1f}% |"
        lines.append(row)

    lines += [
        "",
        "## Total Latency (s), Tokens & Cost ($)",
        "",
        "| Experiment | Avg Latency (s) | Avg Tokens | Avg Thinking Tokens | Total Cost ($) |",
        "| :--- | :---: | :---: | :---: | :---: |",
    ]
    for exp in experiments:
        name = exp["name"]
        lats = [agg_by_exp[name][lv]["latency_s"]["mean"] for lv in range(1, 6)]
        toks = [agg_by_exp[name][lv]["total_tokens"]["mean"] for lv in range(1, 6)]
        thinks = [agg_by_exp[name][lv]["thinking_tokens"]["mean"] for lv in range(1, 6)]
        costs = [agg_by_exp[name][lv]["cost_usd_sum"] for lv in range(1, 6)]
        lines.append(
            f"| {exp['label']} | {np.mean(lats):.2f} | {np.mean(toks):.0f} | {np.mean(thinks):.1f} | ${sum(costs):.6f} |"
        )

    md_path = os.path.join(out_dir, "LANGCHAIN_RESULTS.md")
    with open(md_path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")

    raw_path = os.path.join(out_dir, "langchain_raw_logs.json")
    with open(raw_path, "w", encoding="utf-8") as f:
        json.dump(raw_logs, f, indent=2, default=str)

    print(f"Saved report to {md_path}")
    print(f"Saved raw logs to {raw_path}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Run LangGraph B3 benchmark suite.")
    parser.add_argument("--per-level", type=int, default=5, help="Scenarios per complexity level (default: 5).")
    parser.add_argument("--base-seed", type=int, default=100, help="Scenario RNG base seed (default: 100).")
    parser.add_argument("--call-delay", type=float, default=2.0, help="Delay in seconds between LLM calls.")
    parser.add_argument("--configs", nargs="*", default=None, help="Subset of experiment names to run.")
    parser.add_argument("--include-legacy-b3", action="store_true", help="Also run legacy controller_b3_multi_agent.")
    parser.add_argument("--out-dir", default=DEFAULT_OUT_DIR, help="Output directory inside langchain_b3/results/.")
    parser.add_argument("--dry-run-estimate", action="store_true", help="Print call count estimate and exit.")
    args = parser.parse_args()

    experiments = list(EXPERIMENT_CONFIGS)
    if args.include_legacy_b3:
        experiments.append({
            "name": "legacy_b3_default",
            "kind": "legacy_b3",
            "model": "gemini-flash-lite-latest",
            "label": "Legacy B3 Multi-Agent (gemini-flash-lite-latest)",
        })
    if args.configs:
        wanted = set(args.configs)
        experiments = [e for e in experiments if e["name"] in wanted]

    G_original = create_network()
    scenarios = generate_scenarios(per_level=args.per_level, base_seed=args.base_seed)

    if args.dry_run_estimate:
        _estimate_matrix(experiments, len(scenarios))
        return

    api_key = resolve_gemini_api_key(_REPO_ROOT)
    if not api_key:
        print("Missing GEMINI_API_KEY / GOOGLE_API_KEY (or api_key.txt).")
        sys.exit(1)

    client = genai.Client(api_key=api_key)
    raw_logs: list[dict[str, Any]] = []
    agg_input: dict[str, dict[int, list[dict[str, Any]]]] = {
        e["name"]: {lv: [] for lv in range(1, 6)} for e in experiments
    }

    for idx, sc in enumerate(scenarios, start=1):
        lv = sc["level"]
        sid = sc["scenario_id"]
        G_disrupted, _ = apply_disruptions(G_original, sc["disruptions"])
        print(f"[{idx}/{len(scenarios)}] {sid} (L{lv})")

        sc_entry: dict[str, Any] = {"scenario": sid, "level": lv, "runs": {}}

        for exp in experiments:
            name = exp["name"]
            kind = exp["kind"]

            if kind == "b2":
                dec, lat, pt, ct = controller_b2_single_llm(client, exp["model"], sc, G_original)
                val, pre_v = validate_decision(dec, G_disrupted, sc)
                fin = apply_sop_fallback(val, G_disrupted, sc)
                _, post_v = validate_decision(fin, G_disrupted, sc)
                cost = compute_cost_usd(exp["model"], pt, ct)
                metrics = _score_run(
                    dec, fin, pre_v, post_v, sc, G_original, G_disrupted,
                    lat, pt, ct, cost_usd=cost, thinking_tokens=0,
                )
                sc_entry["runs"][name] = {
                    "metrics": metrics,
                    "requested_model": exp["model"],
                    "pre_violations": pre_v,
                    "post_violations": post_v,
                    "raw_response": dec.get("raw_response", ""),
                }
                time.sleep(args.call_delay)

            elif kind == "legacy_b3":
                dec, lat, pt, ct = controller_b3_multi_agent(
                    client, exp["model"], sc, G_original, call_delay=args.call_delay
                )
                val, pre_v = validate_decision(dec, G_disrupted, sc)
                fin = apply_sop_fallback(val, G_disrupted, sc)
                _, post_v = validate_decision(fin, G_disrupted, sc)
                cost = compute_cost_usd(exp["model"], pt, ct)
                metrics = _score_run(
                    dec, fin, pre_v, post_v, sc, G_original, G_disrupted,
                    lat, pt, ct, cost_usd=cost, thinking_tokens=0,
                )
                sc_entry["runs"][name] = {
                    "metrics": metrics,
                    "requested_model": exp["model"],
                    "pre_violations": pre_v,
                    "post_violations": post_v,
                    "agent_logs": dec.get("agent_logs", {}),
                }
                time.sleep(args.call_delay)

            else:
                dec, lat, pt, ct, tel = controller_b3_langchain(
                    sc, G_original, G_disrupted=G_disrupted,
                    model_config=exp["model_config"], call_delay=args.call_delay, api_key=api_key,
                )
                metrics = _score_run(
                    dec, tel["final_decision"], tel["pre_violations"], tel["post_violations"],
                    sc, G_original, G_disrupted, lat, pt, ct,
                    cost_usd=tel["total_cost_usd"],
                    thinking_tokens=tel["total_thinking_tokens"],
                    per_agent_metrics=tel["per_agent_metrics"],
                )
                sc_entry["runs"][name] = {
                    "metrics": metrics,
                    "model_config": tel["model_config"],
                    "per_agent_metrics": tel["per_agent_metrics"],
                    "pre_violations": tel["pre_violations"],
                    "post_violations": tel["post_violations"],
                    "agent_logs": dec.get("agent_logs", {}),
                }
                time.sleep(args.call_delay)

            agg_input[name][lv].append(metrics)
            print(
                f"   {name:<26} RFR_w={metrics['rfr_weighted']:5.1f}% "
                f"HCVR_pre={metrics['hcvr_pre']:5.1f}% post={metrics['hcvr_post']:4.1f}% "
                f"lat={metrics['latency_s']:.2f}s tok={metrics['total_tokens']} "
                f"think={metrics['thinking_tokens']} cost=${metrics['cost_usd']:.6f}"
            )

        raw_logs.append(sc_entry)

    # Aggregate using run_benchmark.aggregate_results-compatible structure
    agg_by_exp: dict[str, dict[int, dict[str, Any]]] = {}
    for exp in experiments:
        name = exp["name"]
        wrapped = {lv: {"B1_RuleBased": [], "B2_SingleLLM": [], "B3_MultiAgent": agg_input[name][lv]} for lv in range(1, 6)}
        std_agg = aggregate_results(wrapped)
        agg_by_exp[name] = {}
        for lv in range(1, 6):
            entry = dict(std_agg[lv]["B3_MultiAgent"])
            thinks = [m.get("thinking_tokens", 0) for m in agg_input[name][lv]]
            costs = [m.get("cost_usd", 0.0) for m in agg_input[name][lv]]
            entry["thinking_tokens"] = {"mean": float(np.mean(thinks)), "std": float(np.std(thinks))}
            entry["cost_usd_sum"] = float(np.sum(costs))
            agg_by_exp[name][lv] = entry

    _save_report(args.out_dir, experiments, agg_by_exp, raw_logs)


if __name__ == "__main__":
    main()
