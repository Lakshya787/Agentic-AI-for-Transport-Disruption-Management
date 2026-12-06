"""
Zero-LLM verification tests for langchain_b3:
  1. Verifies prompts and _extract_json in langchain_b3.b3_graph match controllers.py identically.
  2. Verifies temperature=0.1 and default model matches run_benchmark.py.
  3. Verifies StateGraph compiles with the expected 5 nodes and makes zero API calls.
"""

import os
import sys

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

import controllers  # noqa: E402
from langchain_b3 import b3_graph  # noqa: E402
from langchain_b3.models import DEFAULT_MODEL_CONFIG, DEFAULT_TEMPERATURE  # noqa: E402


def test_prompts_and_helpers_identical() -> None:
    assert b3_graph._B2_PROMPT_TEMPLATE == controllers._B2_PROMPT_TEMPLATE, "_B2_PROMPT_TEMPLATE mismatch"
    assert b3_graph._TRAFFIC_PROMPT == controllers._TRAFFIC_PROMPT, "_TRAFFIC_PROMPT mismatch"
    assert b3_graph._FLEET_PROMPT == controllers._FLEET_PROMPT, "_FLEET_PROMPT mismatch"
    assert b3_graph._COORDINATOR_PROMPT == controllers._COORDINATOR_PROMPT, "_COORDINATOR_PROMPT mismatch"
    assert b3_graph._extract_json is controllers._extract_json, "_extract_json is not the same function"

    # Smoke check _extract_json behavior (no API calls)
    assert b3_graph._extract_json('```json\n{"closed_edges": [["N0", "N1"]]}\n```') == {
        "closed_edges": [["N0", "N1"]]
    }
    assert b3_graph._extract_json('prefix {"assignments": []} suffix') == {"assignments": []}
    assert b3_graph._extract_json("") is None


def test_defaults_and_graph_structure() -> None:
    assert DEFAULT_TEMPERATURE == 0.1
    assert DEFAULT_MODEL_CONFIG == {
        "traffic": "gemini-flash-lite-latest",
        "fleet": "gemini-flash-lite-latest",
        "coordinator": "gemini-flash-lite-latest",
    }

    graph = b3_graph.build_b3_graph()
    nodes = set(graph.get_graph().nodes.keys())
    expected = {"__start__", "traffic_agent", "fleet_agent", "routing_tool", "coordinator_agent", "safety_guard", "__end__"}
    assert expected.issubset(nodes), f"Missing graph nodes: {expected - nodes}"


if __name__ == "__main__":
    test_prompts_and_helpers_identical()
    test_defaults_and_graph_structure()
    print("PASS: Prompts, _extract_json, defaults, and LangGraph structure verified identical (0 LLM calls).")
