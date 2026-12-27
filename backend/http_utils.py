"""Shared HTTP request helpers for backend routes."""

from flask import request


def json_body() -> dict:
    """Safely parse a JSON object request body.

    Accepts JSON even when Content-Type is omitted (matching legacy force=True),
    but never raises HTML 400 BadRequest on malformed input and never returns a
    non-dict JSON value (list/int/str) that would trigger AttributeError 500s.
    """
    data = request.get_json(force=True, silent=True)
    return data if isinstance(data, dict) else {}
