#!/usr/bin/env python3
"""
Standalone Resumable Benchmark Runner for LangGraph B3 & Control Baselines
══════════════════════════════════════════════════════════════════════════
Writes outputs strictly to langchain_b3/results/ (never touches results/raw_logs.json).
Imports compute_scenario_metrics and aggregate_results from run_benchmark.py unchanged.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
from datetime import datetime, timezone
from typing import Any

import numpy as np
from google import genai

_THIS_DIR = os.path.dirname(os.path.abspath(__file__))
_REPO_ROOT = os.path.dirname(_THIS_DIR)
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from controllers import (  # noqa: E402
    controller_b1_rule_based,
    controller_b2_single_llm,
    controller_b3_multi_agent,
)
from network import apply_disruptions, create_network  # noqa: E402
from run_benchmark import aggregate_results, compute_scenario_metrics  # noqa: E402
from safety_guard import apply_sop_fallback, validate_decision  # noqa: E402
from scenarios import generate_scenarios  # noqa: E402

from langchain_b3.b3_graph import (  # noqa: E402
    DailyQuotaExceededError,
    controller_b2_langchain_nothink,
    controller_b3_langchain,
)
from langchain_b3.models import (  # noqa: E402
    DEFAULT_MODEL_CONFIG,
    KEY_SLOTS,
    compute_cost_usd,
    resolve_gemini_api_key,
)

DEFAULT_OUT_DIR = os.path.join(_THIS_DIR, "results")
CHECKPOINT_FILENAME = "langchain_checkpoint.jsonl"
MANIFEST_FILENAME = "run_manifest.json"

# Ordered cheapest-first (0 LLM calls -> Flash-Lite -> Gemini 2.5 Flash)
EXPERIMENT_CONFIGS: list[dict[str, Any]] = [
    {
        "name": "b1_sop",
        "kind": "b1",
        "label": "B1 Rule-Based SOP",
    },
    {
        "name": "b2_default",
        "kind": "b2",
        "model": "gemini-flash-lite-latest",
        "label": "B2 Single-LLM (gemini-flash-lite-latest)",
    },
    {
        "name": "legacy_b3_default",
        "kind": "legacy_b3",
        "model": "gemini-flash-lite-latest",
        "label": "Legacy B3 Multi-Agent (gemini-flash-lite-latest)",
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
        "name": "b2_flash25",
        "kind": "b2",
        "model": "gemini-2.5-flash",
        "label": "B2 Single-LLM (gemini-2.5-flash, legacy controllers.py — thinking default)",
    },
    {
        "name": "b2_flash25_nothink",
        "kind": "b2_nothink",
        "model": "gemini-2.5-flash",
        "label": "B2 Single-LLM (gemini-2.5-flash, LangChain thinking_budget=0)",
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

_EST_B2_IN_OUT = (650, 280)
_EST_B3_ROLE_IN_OUT = {
    "traffic": (220, 90),
    "fleet": (500, 220),
    "coordinator": (750, 350),
}


def _calls_per_scenario(exp: dict[str, Any]) -> int:
    kind = exp["kind"]
    if kind == "b1":
        return 0
    if kind in ("b2", "b2_nothink"):
        return 1
    return 3


def _flash25_calls_per_scenario(exp: dict[str, Any]) -> int:
    kind = exp["kind"]
    if kind in ("b2", "b2_nothink") and "2.5-flash" in exp.get("model", "") and "lite" not in exp.get("model", ""):
        return 1
    if kind == "lc_b3":
        return sum(1 for m in exp["model_config"].values() if "2.5-flash" in m and "lite" not in m)
    return 0


def _config_signature(exp: dict[str, Any]) -> str:
    payload = {
        "name": exp["name"],
        "kind": exp["kind"],
        "model": exp.get("model"),
        "model_config": exp.get("model_config"),
    }
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode("utf-8")).hexdigest()[:12]


def _parse_configs_arg(raw_configs: list[str] | None) -> list[dict[str, Any]]:
    if not raw_configs:
        return list(EXPERIMENT_CONFIGS)
    wanted: list[str] = []
    for item in raw_configs:
        for part in item.split(","):
            name = part.strip()
            if name:
                wanted.append(name)
    by_name = {e["name"]: e for e in EXPERIMENT_CONFIGS}
    unknown = [w for w in wanted if w not in by_name]
    if unknown:
        raise ValueError(f"Unknown config(s): {unknown}. Valid names: {list(by_name.keys())}")
    return [by_name[w] for w in wanted]


def _estimate_matrix(experiments: list[dict[str, Any]], n_scenarios: int, per_level: int) -> None:
    print(f"Scenarios: {n_scenarios} across L1-L5 (per_level={per_level})")
    total_calls = 0
    total_flash25_calls = 0
    total_lite_calls = 0
    total_est_cost = 0.0
    for exp in experiments:
        kind = exp["kind"]
        calls = n_scenarios * _calls_per_scenario(exp)
        f25 = n_scenarios * _flash25_calls_per_scenario(exp)
        lite = calls - f25
        if kind == "b1":
            est_cost = 0.0
            detail = "deterministic (no LLM)"
        elif kind in ("b2", "b2_nothink"):
            in_t, out_t = _EST_B2_IN_OUT
            est_cost = n_scenarios * compute_cost_usd(exp["model"], in_t, out_t)
            detail = f"{exp['model']} ({'thinking_budget=0' if kind == 'b2_nothink' else 'legacy thinking default'})"
        elif kind == "legacy_b3":
            per_sc = sum(compute_cost_usd(exp["model"], *io) for io in _EST_B3_ROLE_IN_OUT.values())
            est_cost = n_scenarios * per_sc
            detail = exp["model"]
        else:
            cfg = exp["model_config"]
            per_sc = sum(compute_cost_usd(cfg[role], *io) for role, io in _EST_B3_ROLE_IN_OUT.items())
            est_cost = n_scenarios * per_sc
            detail = cfg
        total_calls += calls
        total_flash25_calls += f25
        total_lite_calls += lite
        total_est_cost += est_cost
        print(
            f"  - {exp['name']:<26} {calls:>3} calls (lite={lite:>3}, flash2.5={f25:>3}) | "
            f"est ~${est_cost:.4f} | {detail}"
        )
    print(
        f"Total LLM calls: {total_calls} (flash-lite={total_lite_calls}, gemini-2.5-flash={total_flash25_calls}) | "
        f"Estimated cost: ~${total_est_cost:.4f}"
    )

    if per_level >= 5:
        print("\nRecommended free-tier schedule if gemini-2.5-flash hits daily RPD cap:")
        print("  Day 1 (0 flash2.5 calls, 250 flash-lite calls): --configs b1_sop,b2_default,legacy_b3_default,lc_b3_default_run1,lc_b3_default_run2")
        print("  Day 2 (75 flash2.5 calls + 50 flash-lite):      --append-configs --configs b2_flash25,b2_flash25_nothink,lc_b3_strong_coordinator")
        print("  Day 3 (50 flash2.5 calls + 25 flash-lite):      --append-configs --configs lc_b3_strong_fleet_coord")
        print("  (Or cap any single session with --max-calls N; completed results resume automatically.)")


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


def _load_or_init_manifest(
    manifest_path: str,
    checkpoint_path: str,
    experiments: list[dict[str, Any]],
    per_level: int,
    base_seed: int,
    reset: bool,
    append_configs: bool,
) -> dict[str, Any]:
    exp_names = [e["name"] for e in experiments]
    exp_sigs = {e["name"]: _config_signature(e) for e in experiments}

    if reset:
        for p in (manifest_path, checkpoint_path):
            if os.path.exists(p):
                os.remove(p)

    if os.path.exists(manifest_path):
        with open(manifest_path, "r", encoding="utf-8") as f:
            manifest = json.load(f)
        if manifest.get("per_level") != per_level or manifest.get("base_seed") != base_seed:
            raise RuntimeError(
                f"Setup mismatch with existing {manifest_path}: "
                f"recorded per_level={manifest.get('per_level')}, base_seed={manifest.get('base_seed')} vs "
                f"current per_level={per_level}, base_seed={base_seed}. "
                f"Use --out-dir <new_dir> or --reset to avoid mixing runs."
            )
        prev_sigs = manifest.get("config_signatures", {})
        for name, sig in exp_sigs.items():
            if name in prev_sigs and prev_sigs[name] != sig:
                raise RuntimeError(
                    f"Config definition changed for {name!r}. "
                    f"Use --out-dir <new_dir> or --reset to avoid mixing incompatible configs."
                )
        prev_configs = manifest.get("configs", [])
        if prev_configs != exp_names and not append_configs:
            raise RuntimeError(
                f"Config list mismatch with {manifest_path}: "
                f"recorded={prev_configs} vs current={exp_names}. "
                f"Pass --append-configs to resume/add a subset on the same per_level={per_level}, or --reset / --out-dir."
            )
        # Update manifest with any newly appended configs
        merged_configs = list(prev_configs)
        for name in exp_names:
            if name not in merged_configs:
                merged_configs.append(name)
        manifest["configs"] = merged_configs
        manifest["config_signatures"] = {**prev_sigs, **exp_sigs}
        manifest["updated_at"] = datetime.now(timezone.utc).isoformat()
    else:
        manifest = {
            "per_level": per_level,
            "base_seed": base_seed,
            "configs": exp_names,
            "config_signatures": exp_sigs,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }

    os.makedirs(os.path.dirname(manifest_path), exist_ok=True)
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)
    return manifest


def _load_checkpoint_records(checkpoint_path: str) -> dict[tuple[str, str], dict[str, Any]]:
    records: dict[tuple[str, str], dict[str, Any]] = {}
    if not os.path.exists(checkpoint_path):
        return records
    with open(checkpoint_path, "r", encoding="utf-8") as f:
        for line_no, raw in enumerate(f, start=1):
            s = raw.strip()
            if not s:
                continue
            try:
                rec = json.loads(s)
                key = (rec["config"], rec["scenario"])
                records[key] = rec
            except Exception as e:
                raise RuntimeError(f"Corrupt JSONL line {line_no} in {checkpoint_path}: {e}") from e
    return records


def _append_checkpoint_record(checkpoint_path: str, record: dict[str, Any]) -> None:
    os.makedirs(os.path.dirname(checkpoint_path), exist_ok=True)
    with open(checkpoint_path, "a", encoding="utf-8") as f:
        f.write(json.dumps(record, default=str) + "\n")
        f.flush()
        os.fsync(f.fileno())


def _print_summary_table(
    experiments: list[dict[str, Any]],
    agg_input: dict[str, dict[int, list[dict[str, Any]]]],
) -> None:
    print("\n" + "=" * 108)
    print("  BENCHMARK SUMMARY")
    print("=" * 108)
    print(
        f"{'Experiment':<27} | {'N':>3} | {'RFR_w':>7} | {'HCVR_pre':>8} | {'HCVR_post':>9} | "
        f"{'Lat(s)':>7} | {'Tokens':>7} | {'Think':>6} | {'Retries':>7} | {'429s':>4} | {'Cost($)':>10}"
    )
    print("-" * 108)
    for exp in experiments:
        name = exp["name"]
        all_m = [m for lv in range(1, 6) for m in agg_input[name][lv]]
        if not all_m:
            print(f"{name:<27} |   0 |     N/A |      N/A |       N/A |     N/A |     N/A |    N/A |       0 |    0 | $ 0.000000")
            continue
        retries = sum(am.get("retries", 0) for m in all_m for am in (m.get("per_agent_metrics") or {}).values())
        r429s = sum(am.get("rate_limit_429s", 0) for m in all_m for am in (m.get("per_agent_metrics") or {}).values())
        rfr_w = np.mean([m["rfr_weighted"] for m in all_m])
        hcvr_pre = np.mean([m["hcvr_pre"] for m in all_m])
        hcvr_post = np.mean([m["hcvr_post"] for m in all_m])
        lat = np.mean([m["latency_s"] for m in all_m])
        tok = np.mean([m["total_tokens"] for m in all_m])
        think = np.mean([m.get("thinking_tokens", 0) for m in all_m])
        cost = sum(m["cost_usd"] for m in all_m)
        print(
            f"{name:<27} | {len(all_m):>3} | {rfr_w:>6.1f}% | {hcvr_pre:>7.1f}% | {hcvr_post:>8.1f}% | "
            f"{lat:>7.2f} | {tok:>7.0f} | {think:>6.1f} | {retries:>7} | {r429s:>4} | ${cost:>9.6f}"
        )
    print("=" * 108)


def _save_report(
    out_dir: str,
    experiments: list[dict[str, Any]],
    agg_by_exp: dict[str, dict[int, dict[str, Any]]],
    agg_input: dict[str, dict[int, list[dict[str, Any]]]],
    raw_logs: list[dict[str, Any]],
) -> None:
    os.makedirs(out_dir, exist_ok=True)
    lines = [
        "# LangGraph B3 & Control Benchmark Results",
        "",
        "Generated strictly in `langchain_b3/results/` without modifying `results/raw_logs.json`.",
        "All completed rows were scored on identical scenarios (`generate_scenarios`).",
        "Thinking is disabled (`thinking_budget=0`) for LangGraph `gemini-2.5-flash` and `b2_flash25_nothink` calls; `thinking_tokens` is logged separately. Legacy `b2_flash25` (`controllers.py:controller_b2_single_llm`) runs unchanged with Gemini 2.5 Flash's default thinking behavior.",
        "",
    ]

    def _add_level_table(title: str, metric_key: str, fmt: str) -> None:
        lines.extend([
            f"## {title}",
            "",
            "| Experiment | L1 | L2 | L3 | L4 | L5 |",
            "| :--- | :---: | :---: | :---: | :---: | :---: |",
        ])
        for exp in experiments:
            name = exp["name"]
            row = f"| {exp['label']} |"
            for lv in range(1, 6):
                if not agg_input[name][lv]:
                    row += " — |"
                else:
                    stat = agg_by_exp[name][lv][metric_key]
                    row += f" {stat['mean']:{fmt}} ± {stat['std']:{fmt}} |"
            lines.append(row)
        lines.append("")

    _add_level_table("Priority-Weighted Fulfillment Rate (RFR_w %)", "rfr_weighted", ".1f")
    _add_level_table("Pre-Guard Hard Constraint Violation Rate (HCVR_pre %)", "hcvr_pre", ".1f")
    _add_level_table("Post-Guard Hard Constraint Violation Rate (HCVR_post %)", "hcvr_post", ".1f")
    _add_level_table("Execution Latency (s)", "latency_s", ".2f")
    _add_level_table("Total Tokens Consumed", "total_tokens", ".0f")
    _add_level_table("Cost per Scenario ($)", "cost_usd", ".6f")

    lines += [
        "## Overall Summary, Thinking Tokens, Retries, 429s & Errors",
        "",
        "| Experiment | Scenarios | Mean RFR_w (%) | Mean HCVR_pre (%) | Max HCVR_post (%) | Mean Latency (s) | Mean Tokens | Mean Thinking Tokens | Total Cost ($) | Retries | 429s | Errors |",
        "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
    ]
    for exp in experiments:
        name = exp["name"]
        all_m = [m for lv in range(1, 6) for m in agg_input[name][lv]]
        if not all_m:
            lines.append(f"| {exp['label']} | 0 | — | — | — | — | — | — | $0.000000 | 0 | 0 | 0 |")
            continue
        retries = sum(am.get("retries", 0) for m in all_m for am in (m.get("per_agent_metrics") or {}).values())
        r429s = sum(am.get("rate_limit_429s", 0) for m in all_m for am in (m.get("per_agent_metrics") or {}).values())
        errors = sum(1 for m in all_m for am in (m.get("per_agent_metrics") or {}).values() if am.get("error"))
        lines.append(
            f"| {exp['label']} | {len(all_m)} | {np.mean([m['rfr_weighted'] for m in all_m]):.1f} | "
            f"{np.mean([m['hcvr_pre'] for m in all_m]):.1f} | "
            f"{np.max([m['hcvr_post'] for m in all_m]):.1f} | "
            f"{np.mean([m['latency_s'] for m in all_m]):.2f} | "
            f"{np.mean([m['total_tokens'] for m in all_m]):.0f} | "
            f"{np.mean([m.get('thinking_tokens', 0) for m in all_m]):.1f} | "
            f"${sum(m['cost_usd'] for m in all_m):.6f} | {retries} | {r429s} | {errors} |"
        )
    lines.append("")

    lines += [
        "## Per-Agent Latency, Tokens, Retries, 429s & Observed `model_version`",
        "",
        "| Experiment | Agent | Requested Model | Observed `model_version` | Latency (s, mean ± std) | Input Tokens (mean) | Output Tokens (mean) | Thinking Tokens (mean) | Retries | 429s |",
        "| :--- | :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |",
    ]
    for exp in experiments:
        if exp["kind"] not in ("lc_b3", "b2_nothink"):
            continue
        name = exp["name"]
        all_m = [m for lv in range(1, 6) for m in agg_input[name][lv]]
        agent_keys = ("b2_single",) if exp["kind"] == "b2_nothink" else ("traffic", "fleet", "coordinator")
        for agent in agent_keys:
            ams = [m["per_agent_metrics"][agent] for m in all_m if m.get("per_agent_metrics") and agent in m["per_agent_metrics"]]
            if not ams:
                continue
            req_model = ams[0]["requested_model"]
            versions = ", ".join(sorted({am["model_version"] for am in ams}))
            lats = [am["latency_s"] for am in ams]
            ins = [am["input_tokens"] for am in ams]
            outs = [am["output_tokens"] for am in ams]
            thinks = [am.get("thinking_tokens", 0) for am in ams]
            retries = sum(am.get("retries", 0) for am in ams)
            r429s = sum(am.get("rate_limit_429s", 0) for am in ams)
            lines.append(
                f"| {name} | {agent} | `{req_model}` | `{versions}` | "
                f"{np.mean(lats):.2f} ± {np.std(lats):.2f} | {np.mean(ins):.1f} | {np.mean(outs):.1f} | {np.mean(thinks):.1f} | {retries} | {r429s} |"
            )
    lines.append("")

    have_repro = all(
        k in agg_input and any(agg_input[k][lv] for lv in range(1, 6))
        for k in ("lc_b3_default_run1", "lc_b3_default_run2", "legacy_b3_default")
    )
    if have_repro:
        r1 = [m for lv in range(1, 6) for m in agg_input["lc_b3_default_run1"][lv]]
        r2 = [m for lv in range(1, 6) for m in agg_input["lc_b3_default_run2"][lv]]
        leg = [m for lv in range(1, 6) for m in agg_input["legacy_b3_default"][lv]]

        r1_rfr, r2_rfr, leg_rfr = np.mean([m["rfr_weighted"] for m in r1]), np.mean([m["rfr_weighted"] for m in r2]), np.mean([m["rfr_weighted"] for m in leg])
        r1_hc, r2_hc, leg_hc = np.mean([m["hcvr_pre"] for m in r1]), np.mean([m["hcvr_pre"] for m in r2]), np.mean([m["hcvr_pre"] for m in leg])
        r1_tok, r2_tok, leg_tok = np.mean([m["total_tokens"] for m in r1]), np.mean([m["total_tokens"] for m in r2]), np.mean([m["total_tokens"] for m in leg])

        lc_mean_rfr = 0.5 * (r1_rfr + r2_rfr)
        spread_rfr = abs(r1_rfr - r2_rfr)
        diff_rfr = abs(lc_mean_rfr - leg_rfr)

        lc_mean_hc = 0.5 * (r1_hc + r2_hc)
        spread_hc = abs(r1_hc - r2_hc)
        diff_hc = abs(lc_mean_hc - leg_hc)

        lc_mean_tok = 0.5 * (r1_tok + r2_tok)
        spread_tok = abs(r1_tok - r2_tok)
        diff_tok = abs(lc_mean_tok - leg_tok)

        rfr_agree = diff_rfr <= max(spread_rfr, 2.0)
        hc_agree = diff_hc <= max(spread_hc, 5.0)
        verdict = (
            "YES — `lc_b3_default` reproduces `legacy_b3_default` within run-to-run spread."
            if (rfr_agree and hc_agree)
            else "NO / PARTIAL — `lc_b3_default` differs from `legacy_b3_default` by more than the run1–run2 spread (see deltas below)."
        )

        lines += [
            "## Reproduction Check: `lc_b3_default` (Run 1 vs Run 2) vs `legacy_b3_default`",
            "",
            "| Metric | `lc_b3_default_run1` | `lc_b3_default_run2` | Run1–Run2 Spread | `legacy_b3_default` | `|LC Mean − Legacy|` |",
            "| :--- | :---: | :---: | :---: | :---: | :---: |",
            f"| Mean `RFR_w` (%) | {r1_rfr:.2f} | {r2_rfr:.2f} | {spread_rfr:.2f} | {leg_rfr:.2f} | {diff_rfr:.2f} |",
            f"| Mean `HCVR_pre` (%) | {r1_hc:.2f} | {r2_hc:.2f} | {spread_hc:.2f} | {leg_hc:.2f} | {diff_hc:.2f} |",
            f"| Mean Tokens | {r1_tok:.1f} | {r2_tok:.1f} | {spread_tok:.1f} | {leg_tok:.1f} | {diff_tok:.1f} |",
            "",
            f"**Plain Verdict:** {verdict}",
            "",
        ]

    md_path = os.path.join(out_dir, "LANGCHAIN_RESULTS.md")
    with open(md_path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))

    raw_path = os.path.join(out_dir, "langchain_raw_logs.json")
    with open(raw_path, "w", encoding="utf-8") as f:
        json.dump(raw_logs, f, indent=2, default=str)

    print(f"Saved report to {md_path}")
    print(f"Saved raw logs to {raw_path}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Run resumable LangGraph B3 benchmark suite.")
    parser.add_argument("--per-level", type=int, default=5, help="Scenarios per complexity level (default: 5).")
    parser.add_argument("--base-seed", type=int, default=100, help="Scenario RNG base seed (default: 100).")
    parser.add_argument("--call-delay", type=float, default=4.0, help="Delay in seconds between LLM calls (default: 4.0).")
    parser.add_argument("--configs", nargs="*", default=None, help="Comma-separated or space-separated config names.")
    parser.add_argument("--max-calls", type=int, default=None, help="Stop cleanly after at most N LLM calls in this run.")
    parser.add_argument("--key-slot", choices=KEY_SLOTS, default="shared", help="Explicit API key slot to use (no rotation).")
    parser.add_argument("--append-configs", action="store_true", help="Allow adding/running a different config subset on the same per_level/base_seed.")
    parser.add_argument("--reset", action="store_true", help="Clear existing checkpoint and manifest in --out-dir before starting.")
    parser.add_argument("--include-legacy-b3", action="store_true", help="Kept for compatibility; legacy_b3_default is included by default.")
    parser.add_argument("--skip-legacy-b3", action="store_true", help="Exclude legacy_b3_default.")
    parser.add_argument("--out-dir", default=DEFAULT_OUT_DIR, help="Output directory inside langchain_b3/results/.")
    parser.add_argument("--dry-run-estimate", action="store_true", help="Print call count & cost estimate and exit.")
    args = parser.parse_args()

    experiments = _parse_configs_arg(args.configs)
    if args.skip_legacy_b3:
        experiments = [e for e in experiments if e["name"] != "legacy_b3_default"]

    G_original = create_network()
    scenarios = generate_scenarios(per_level=args.per_level, base_seed=args.base_seed)

    if args.dry_run_estimate:
        _estimate_matrix(experiments, len(scenarios), args.per_level)
        return

    checkpoint_path = os.path.join(args.out_dir, CHECKPOINT_FILENAME)
    manifest_path = os.path.join(args.out_dir, MANIFEST_FILENAME)
    manifest = _load_or_init_manifest(
        manifest_path=manifest_path,
        checkpoint_path=checkpoint_path,
        experiments=experiments,
        per_level=args.per_level,
        base_seed=args.base_seed,
        reset=args.reset,
        append_configs=args.append_configs,
    )
    existing_records = _load_checkpoint_records(checkpoint_path)

    # Only require API key if at least one uncompleted LLM run remains
    needs_llm = any(
        _calls_per_scenario(exp) > 0 and (exp["name"], sc["scenario_id"]) not in existing_records
        for exp in experiments
        for sc in scenarios
    )
    api_key = ""
    key_source = None
    client = None
    if needs_llm:
        api_key, key_source = resolve_gemini_api_key(_REPO_ROOT, key_slot=args.key_slot)
        if not api_key:
            print(
                f"Missing API key for slot={args.key_slot!r}. "
                f"Checked environment and .env (without rotating keys)."
            )
            sys.exit(1)
        print(f"Using API key slot={args.key_slot} ({key_source})")
        client = genai.Client(api_key=api_key)

    calls_used = 0
    stopped_reason: str | None = None

    for exp in experiments:
        name = exp["name"]
        kind = exp["kind"]
        needed_calls = _calls_per_scenario(exp)
        print(f"\n=== Config: {name} ({exp['label']}) ===")

        for idx, sc in enumerate(scenarios, start=1):
            sid = sc["scenario_id"]
            lv = sc["level"]
            if (name, sid) in existing_records:
                print(f"  [{idx}/{len(scenarios)}] {sid} — skipped (already in checkpoint)")
                continue

            if args.max_calls is not None and calls_used + needed_calls > args.max_calls:
                stopped_reason = (
                    f"Reached --max-calls={args.max_calls} limit "
                    f"(used={calls_used}, next {name}/{sid} needs {needed_calls} calls)."
                )
                print(f"\nSTOPPED: {stopped_reason}")
                break

            G_disrupted, _ = apply_disruptions(G_original, sc["disruptions"])
            print(f"  [{idx}/{len(scenarios)}] {sid} (L{lv})...")

            try:
                if kind == "b1":
                    t0 = time.time()
                    dec = controller_b1_rule_based(sc, G_original)
                    lat = time.time() - t0
                    val, pre_v = validate_decision(dec, G_disrupted, sc)
                    fin = apply_sop_fallback(val, G_disrupted, sc)
                    _, post_v = validate_decision(fin, G_disrupted, sc)
                    metrics = _score_run(
                        dec, fin, pre_v, post_v, sc, G_original, G_disrupted,
                        lat, 0, 0, cost_usd=0.0, thinking_tokens=0,
                    )
                    record = {
                        "config": name,
                        "scenario": sid,
                        "level": lv,
                        "per_level": args.per_level,
                        "base_seed": args.base_seed,
                        "metrics": metrics,
                        "pre_violations": pre_v,
                        "post_violations": post_v,
                        "llm_calls_made": 0,
                        "timestamp": datetime.now(timezone.utc).isoformat(),
                    }

                elif kind == "b2":
                    dec, lat, pt, ct = controller_b2_single_llm(client, exp["model"], sc, G_original)
                    calls_used += 1
                    val, pre_v = validate_decision(dec, G_disrupted, sc)
                    fin = apply_sop_fallback(val, G_disrupted, sc)
                    _, post_v = validate_decision(fin, G_disrupted, sc)
                    cost = compute_cost_usd(exp["model"], pt, ct)
                    metrics = _score_run(
                        dec, fin, pre_v, post_v, sc, G_original, G_disrupted,
                        lat, pt, ct, cost_usd=cost, thinking_tokens=0,
                    )
                    record = {
                        "config": name,
                        "scenario": sid,
                        "level": lv,
                        "per_level": args.per_level,
                        "base_seed": args.base_seed,
                        "metrics": metrics,
                        "requested_model": exp["model"],
                        "pre_violations": pre_v,
                        "post_violations": post_v,
                        "raw_response": dec.get("raw_response", ""),
                        "llm_calls_made": 1,
                        "timestamp": datetime.now(timezone.utc).isoformat(),
                    }
                    if args.call_delay > 0:
                        time.sleep(args.call_delay)

                elif kind == "b2_nothink":
                    dec, lat, pt, ct, call_m = controller_b2_langchain_nothink(
                        sc, G_original, model_name=exp["model"], api_key=api_key, key_slot=args.key_slot
                    )
                    calls_used += 1
                    val, pre_v = validate_decision(dec, G_disrupted, sc)
                    fin = apply_sop_fallback(val, G_disrupted, sc)
                    _, post_v = validate_decision(fin, G_disrupted, sc)
                    metrics = _score_run(
                        dec, fin, pre_v, post_v, sc, G_original, G_disrupted,
                        lat, pt, ct, cost_usd=call_m["cost_usd"],
                        thinking_tokens=call_m["thinking_tokens"],
                        per_agent_metrics={"b2_single": call_m},
                    )
                    record = {
                        "config": name,
                        "scenario": sid,
                        "level": lv,
                        "per_level": args.per_level,
                        "base_seed": args.base_seed,
                        "metrics": metrics,
                        "requested_model": exp["model"],
                        "per_agent_metrics": {"b2_single": call_m},
                        "pre_violations": pre_v,
                        "post_violations": post_v,
                        "raw_response": dec.get("raw_response", ""),
                        "llm_calls_made": 1,
                        "timestamp": datetime.now(timezone.utc).isoformat(),
                    }
                    if args.call_delay > 0:
                        time.sleep(args.call_delay)

                elif kind == "legacy_b3":
                    dec, lat, pt, ct = controller_b3_multi_agent(
                        client, exp["model"], sc, G_original, call_delay=args.call_delay
                    )
                    calls_used += 3
                    val, pre_v = validate_decision(dec, G_disrupted, sc)
                    fin = apply_sop_fallback(val, G_disrupted, sc)
                    _, post_v = validate_decision(fin, G_disrupted, sc)
                    cost = compute_cost_usd(exp["model"], pt, ct)
                    metrics = _score_run(
                        dec, fin, pre_v, post_v, sc, G_original, G_disrupted,
                        lat, pt, ct, cost_usd=cost, thinking_tokens=0,
                    )
                    record = {
                        "config": name,
                        "scenario": sid,
                        "level": lv,
                        "per_level": args.per_level,
                        "base_seed": args.base_seed,
                        "metrics": metrics,
                        "requested_model": exp["model"],
                        "pre_violations": pre_v,
                        "post_violations": post_v,
                        "agent_logs": dec.get("agent_logs", {}),
                        "llm_calls_made": 3,
                        "timestamp": datetime.now(timezone.utc).isoformat(),
                    }
                    if args.call_delay > 0:
                        time.sleep(args.call_delay)

                else:
                    dec, lat, pt, ct, tel = controller_b3_langchain(
                        sc, G_original, G_disrupted=G_disrupted,
                        model_config=exp["model_config"], call_delay=args.call_delay,
                        api_key=api_key, key_slot=args.key_slot,
                    )
                    calls_used += 3
                    metrics = _score_run(
                        dec, tel["final_decision"], tel["pre_violations"], tel["post_violations"],
                        sc, G_original, G_disrupted, lat, pt, ct,
                        cost_usd=tel["total_cost_usd"],
                        thinking_tokens=tel["total_thinking_tokens"],
                        per_agent_metrics=tel["per_agent_metrics"],
                    )
                    record = {
                        "config": name,
                        "scenario": sid,
                        "level": lv,
                        "per_level": args.per_level,
                        "base_seed": args.base_seed,
                        "metrics": metrics,
                        "model_config": tel["model_config"],
                        "per_agent_metrics": tel["per_agent_metrics"],
                        "pre_violations": tel["pre_violations"],
                        "post_violations": tel["post_violations"],
                        "agent_logs": dec.get("agent_logs", {}),
                        "llm_calls_made": 3,
                        "timestamp": datetime.now(timezone.utc).isoformat(),
                    }
                    if args.call_delay > 0:
                        time.sleep(args.call_delay)

            except DailyQuotaExceededError as dq:
                stopped_reason = f"Daily quota exhausted: slot={dq.key_slot} model={dq.model_name}"
                print(f"\nSTOPPED IMMEDIATELY: {stopped_reason}")
                print("Progress saved in checkpoint; not retrying or switching keys.")
                break

            _append_checkpoint_record(checkpoint_path, record)
            existing_records[(name, sid)] = record
            print(
                f"     RFR_w={metrics['rfr_weighted']:5.1f}% "
                f"HCVR_pre={metrics['hcvr_pre']:5.1f}% post={metrics['hcvr_post']:4.1f}% "
                f"lat={metrics['latency_s']:.2f}s tok={metrics['total_tokens']} "
                f"think={metrics['thinking_tokens']} cost=${metrics['cost_usd']:.6f}"
            )

        if stopped_reason:
            break

    # Rebuild aggregated report across all completed records in checkpoint
    all_exp_names = manifest["configs"]
    by_name = {e["name"]: e for e in EXPERIMENT_CONFIGS}
    report_experiments = [by_name[n] for n in all_exp_names if n in by_name]

    agg_input: dict[str, dict[int, list[dict[str, Any]]]] = {
        e["name"]: {lv: [] for lv in range(1, 6)} for e in report_experiments
    }
    raw_logs_by_sc: dict[str, dict[str, Any]] = {
        sc["scenario_id"]: {"scenario": sc["scenario_id"], "level": sc["level"], "runs": {}}
        for sc in scenarios
    }
    for (cfg_name, sid), rec in existing_records.items():
        if cfg_name in agg_input:
            agg_input[cfg_name][rec["level"]].append(rec["metrics"])
        if sid in raw_logs_by_sc:
            raw_logs_by_sc[sid]["runs"][cfg_name] = rec

    agg_by_exp: dict[str, dict[int, dict[str, Any]]] = {}
    for exp in report_experiments:
        name = exp["name"]
        wrapped = {lv: {"B1_RuleBased": [], "B2_SingleLLM": [], "B3_MultiAgent": agg_input[name][lv]} for lv in range(1, 6)}
        std_agg = aggregate_results(wrapped)
        agg_by_exp[name] = {}
        for lv in range(1, 6):
            entry = dict(std_agg[lv]["B3_MultiAgent"])
            thinks = [m.get("thinking_tokens", 0) for m in agg_input[name][lv]]
            costs = [m.get("cost_usd", 0.0) for m in agg_input[name][lv]]
            entry["thinking_tokens"] = {"mean": float(np.mean(thinks)) if thinks else 0.0, "std": float(np.std(thinks)) if thinks else 0.0}
            entry["cost_usd"] = {"mean": float(np.mean(costs)) if costs else 0.0, "std": float(np.std(costs)) if costs else 0.0}
            entry["cost_usd_sum"] = float(np.sum(costs))
            agg_by_exp[name][lv] = entry

    _print_summary_table(report_experiments, agg_input)
    _save_report(args.out_dir, report_experiments, agg_by_exp, agg_input, list(raw_logs_by_sc.values()))

    if stopped_reason:
        print(f"\nExiting early ({stopped_reason}). Calls used this session: {calls_used}.")
        sys.exit(2)


if __name__ == "__main__":
    main()
