"""
Model factory, pricing, and usage telemetry helpers for LangGraph B3.
Gemini models only (no OpenAI/Anthropic dependencies).
"""

from __future__ import annotations

import os
from typing import Any

from langchain_google_genai import ChatGoogleGenerativeAI

DEFAULT_TEMPERATURE = 0.1

DEFAULT_MODEL_CONFIG: dict[str, str] = {
    "traffic": "gemini-flash-lite-latest",
    "fleet": "gemini-flash-lite-latest",
    "coordinator": "gemini-flash-lite-latest",
}

# Verify against the provider's pricing page (https://ai.google.dev/gemini-api/docs/pricing)
# Date checked: 2026-12-07
# Format: model_name -> (input_usd_per_1m_tokens, output_usd_per_1m_tokens)
MODEL_PRICING_PER_1M: dict[str, tuple[float, float]] = {
    "gemini-flash-lite-latest": (0.10, 0.40),
    "gemini-2.5-flash-lite": (0.10, 0.40),
    "gemini-2.5-flash": (0.15, 0.60),
    "gemini-2.5-pro": (1.25, 10.00),
}


def resolve_gemini_api_key(repo_root: str) -> str:
    """Resolve Gemini API key from api_key.txt or environment variables."""
    key_file = os.path.join(repo_root, "api_key.txt")
    if os.path.exists(key_file):
        with open(key_file, "r", encoding="utf-8") as f:
            key = f.read().strip()
        if key:
            return key
    return os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or ""


def compute_cost_usd(model_name: str, input_tokens: int, output_tokens: int) -> float:
    """Compute USD cost for a single LLM call using MODEL_PRICING_PER_1M."""
    in_rate, out_rate = MODEL_PRICING_PER_1M.get(model_name, (0.10, 0.40))
    return (input_tokens / 1_000_000.0 * in_rate) + (output_tokens / 1_000_000.0 * out_rate)


def build_chat_model(
    model_name: str,
    api_key: str,
    temperature: float = DEFAULT_TEMPERATURE,
) -> ChatGoogleGenerativeAI:
    """
    Instantiate a LangChain Gemini chat model with:
      - temperature=0.1 (matching controllers.py:_call_gemini)
      - max_retries=0 (so backoff is controlled identically to _call_gemini)
      - thinking_budget=0 for gemini-2.5-flash so thinking is disabled
    """
    kwargs: dict[str, Any] = {
        "model": model_name,
        "google_api_key": api_key,
        "temperature": temperature,
        "max_retries": 0,
    }
    if "2.5-flash" in model_name and "lite" not in model_name:
        kwargs["thinking_budget"] = 0
    return ChatGoogleGenerativeAI(**kwargs)


def extract_usage_and_version(response: Any, requested_model: str, prompt: str, text: str) -> dict[str, Any]:
    """
    Extract input, output, and thinking tokens from AIMessage.usage_metadata,
    plus exact model_version from response_metadata.
    """
    usage = getattr(response, "usage_metadata", None) or {}
    if isinstance(usage, dict):
        pt = int(usage.get("input_tokens") or 0)
        ct = int(usage.get("output_tokens") or 0)
        out_details = usage.get("output_token_details") or {}
        thinking_tokens = int(out_details.get("reasoning") or 0) if isinstance(out_details, dict) else 0
    else:
        pt = int(getattr(usage, "input_tokens", 0) or 0)
        ct = int(getattr(usage, "output_tokens", 0) or 0)
        out_details = getattr(usage, "output_token_details", None) or {}
        thinking_tokens = int(out_details.get("reasoning", 0) or 0) if isinstance(out_details, dict) else 0

    if pt == 0 and ct == 0:
        pt = len(prompt) // 4
        ct = len(text) // 4

    resp_meta = getattr(response, "response_metadata", None) or {}
    model_version = (
        resp_meta.get("model_version")
        or resp_meta.get("model_name")
        or requested_model
    )

    return {
        "input_tokens": pt,
        "output_tokens": ct,
        "thinking_tokens": thinking_tokens,
        "total_tokens": pt + ct,
        "model_version": model_version,
    }
