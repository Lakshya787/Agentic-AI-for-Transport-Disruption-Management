"""
LangGraph Multi-Agent B3 Controller & Benchmark Package.
Isolated under langchain_b3/ without modifying any existing project files.
"""

from langchain_b3.b3_graph import build_b3_graph, controller_b3_langchain
from langchain_b3.models import DEFAULT_MODEL_CONFIG, MODEL_PRICING_PER_1M

__all__ = [
    "build_b3_graph",
    "controller_b3_langchain",
    "DEFAULT_MODEL_CONFIG",
    "MODEL_PRICING_PER_1M",
]
