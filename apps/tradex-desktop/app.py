"""TradeX configurable options-chain dashboard.

This app fetches user-configured public pages and extracts rows with CSS selectors.
Use only sources you are permitted to access; respect each site's rate limits/terms.
"""
from __future__ import annotations

import json
import csv
import io
import math
import mimetypes
import os
import queue
import re
import socket
import sqlite3
import subprocess
import sys
import ssl
import threading
import time
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, time as datetime_time, timedelta, timezone
from pathlib import Path
from typing import Any, Optional
from urllib.parse import parse_qsl, urlencode, urljoin, urlparse, urlunparse
from zoneinfo import ZoneInfo

# Prefer IPv4 to avoid macOS LibreSSL IPv6 timeout on Google Sheets API
_orig_getaddrinfo = socket.getaddrinfo
def _getaddrinfo_v4(*args, **kwargs):
    res = _orig_getaddrinfo(*args, **kwargs)
    v4 = [r for r in res if r[0] == socket.AF_INET]
    return v4 if v4 else res
socket.getaddrinfo = _getaddrinfo_v4

import requests
from bs4 import BeautifulSoup
from flask import Flask, jsonify, render_template_string, request
from werkzeug.serving import make_server
from chart_analyzer import analyze_url as analyze_groww_chart, chart_png, parse_instrument, pivot_minute_prices
import groww_scraper as _groww_scraper
from technical_analysis import analyze_market as analyze_technical_market, get_live_price as get_technical_live_price, warm_multi_timeframe, get_timeframe_biases, warm_long_history, get_long_term_context
from market_intelligence import build_market_intelligence
from gold_liquidity import fetch_candles as fetch_gold_liquidity_candles, fetch_india_market_adjustment, fetch_live as fetch_gold_liquidity_live, fetch_ticker as fetch_gold_liquidity_ticker, fetch_usd_inr

# Shared HTTP session for Groww scraping (connection-pool reuse)
_groww_session = _groww_scraper._make_session(retries=2, backoff=1.0)

PROJECT_ROOT = Path(__file__).parent
DATA_DIR = Path(os.environ.get("TRADEX_DATA_DIR", PROJECT_ROOT)).expanduser().resolve()
DATA_DIR.mkdir(parents=True, exist_ok=True)
CONFIG_PATH = DATA_DIR / "tradex_config.json"
SNAPSHOT_INTERVAL_SECONDS = 60.0
SHEETS_MIN_WRITE_INTERVAL_SECONDS = 60.0
MARKET_TIMEZONE = ZoneInfo("Asia/Kolkata")
MARKET_START = datetime_time(9, 15)
MARKET_END = datetime_time(15, 39)
MCX_START = datetime_time(9, 0)
MCX_END = datetime_time(23, 30)
app = Flask(__name__)
# Provide a test_client method if missing (Werkzeug fallback)
# Test client shim removed; Flask provides its own test_client.
# Expose the Flask instance via 'app.app' for compatibility with tests
app.app = app
lock = threading.RLock()
state: dict[str, Any] = {"running": False, "scanning": False, "last_update": None, "rows": [], "error": None,
                         "option_chain_rows": [],
                         "option_chain_complete": False,
                         "full_chain_expiries": {},
                         "underlying_prices": {},
                         "underlying_details": {},
                         "last_option_prices": {},
                         "sheets_error": None, "sheets_last_write": None, "sheets_rows_written": 0,
                         "sheets_pending": False, "sheets_write_started": False,
                         "sheets_next_write_at": None, "sheets_wait_started_at": None,
                         "sheets_wait_seconds": 0, "matched_rows": 0, "source_rows": 0, "logs": []}
stop_event = threading.Event()
refresh_event = threading.Event()
force_scan_event = threading.Event()
scraping_enabled = False
_last_telegram_live_scan_sent = 0.0
_telegram_live_scan_started_at = time.monotonic()
last_dashboard_activity = time.monotonic()
IDLE_SHUTDOWN_SECONDS = 3600
playwright_runtime = None
rendered_browser = None
rendered_pages: dict[str, Any] = {}
rendered_page_refresh: dict[str, float] = {}
rendered_page_retry_at: dict[str, float] = {}
rendered_page_errors: dict[str, str] = {}
sheets_queue: queue.Queue = queue.Queue(maxsize=1)
http_server = None
chart_results: dict[str, Any] = {"analysis": None, "rows": [], "table": [], "analyses": []}
HISTORICAL_WIDE_ROWS_KEY = "__historical_wide_rows__"
offhours_history: dict[str, Any] = {"session_date": None, "jobs": [], "position": 0,
                                   "wide_by_time": {}, "complete": False}


def log_event(message: str, level: str = "info") -> None:
    """Keep a small, newest-first activity log for the dashboard."""
    entry = {"time": datetime.now().astimezone().isoformat(timespec="seconds"),
             "message": str(message), "level": level}
    with lock:
        state["logs"].insert(0, entry)
        del state["logs"][100:]

DEFAULT_CONFIG: dict[str, Any] = {
    "refresh_seconds": 5,
    "indices": [],
    "sheets": {"enabled": False, "spreadsheet_id": "", "credentials_file": "", "worksheet": "Options"},
}

BUILTIN_CRUDE_MINI = {
    "category": "commodity", "name": "CRUDEOILM", "display_name": "Crude Oil Mini",
    "lot_size": 10, "url": "https://groww.in/commodities/options/mcx_crudeoilm",
    "selected_expiry": "", "exclude_illiquid": True, "browser_rendered": False,
    "strikes": [], "selectors": {},
}


def load_config() -> dict[str, Any]:
    if CONFIG_PATH.exists():
        try:
            data = json.loads(CONFIG_PATH.read_text())
            merged = {**DEFAULT_CONFIG, **data, "sheets": {**DEFAULT_CONFIG["sheets"], **data.get("sheets", {})}}
            indices = list(merged.get("indices") or [])
            if not any(str(item.get("name", "")).upper() == "CRUDEOILM" for item in indices):
                indices.append(dict(BUILTIN_CRUDE_MINI))
            merged["indices"] = indices
            return merged
        except (ValueError, OSError):
            pass
    result = json.loads(json.dumps(DEFAULT_CONFIG))
    result["indices"] = [dict(BUILTIN_CRUDE_MINI)]
    return result


config = load_config()

DEFAULT_WORKLOADS = {
    "sections": {"terminal": False, "pnl": False, "technical": False, "gold_liquidity": False},
    "instruments": {"NIFTY": False, "SENSEX": False, "GOLDM": False, "SILVERM": False, "CRUDEOILM": False},
}
WORKLOADS_PATH = DATA_DIR / "workloads.json"
TRADING_SETTINGS_PATH = DATA_DIR / "trading_settings.json"
TELEGRAM_SETTINGS_PATH = DATA_DIR / "telegram_settings.json"
WALLET_SETTINGS_PATH = DATA_DIR / "wallet_settings.json"
WALLET_MARKET_NAMES = ("NIFTY", "SENSEX", "GOLDM", "SILVERM", "CRUDEOILM")
WALLET_STRATEGIES = {"alpha", "beta", "gamma"}
ALLOWED_TRADING_WINDOWS = {300, 600, 900, 1800, 3600, 7200, 14400}
ALLOWED_AUTO_ENTRY_CONFIRMATION_SECONDS = {1, 2, 3, 5, 10, 15, 30}
ALLOWED_MINIMUM_HOLD_SECONDS = {0, 5, 10, 15, 30, 60, 120}
DEFAULT_TRADING_SETTINGS = {
    "auto_trade_cooldown_seconds": 900,
    "pair_history_window_seconds": 900,
    "auto_entry_confirmation_seconds": 3,
    "minimum_trade_hold_seconds": 10,
    "live_strikes_each_side": 3,
}
ALLOWED_LIVE_STRIKE_WINDOWS = {1, 2, 3, 4, 5, 7, 10}


def _wallet_number(value: Any) -> Optional[float]:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _default_wallet_market() -> dict[str, Any]:
    return {
        "enabled": False, "auto_entry_enabled": False, "budget_cap": 0.0, "strategy": "alpha",
        "strategies_enabled": ["alpha"], "auto_entry_strategies": [],
        "auto_discount": 80.0, "auto_discount_mode": "percent",
        "take_profit": 0.3, "take_profit_mode": "percent",
        "stop_loss": 0.6, "stop_loss_mode": "percent",
    }


def _normalize_wallet_settings(data: Any) -> dict[str, Any]:
    incoming = data if isinstance(data, dict) else {}
    result: dict[str, Any] = {"main_balance": incoming.get("main_balance"), "markets": {}}
    if result["main_balance"] is not None:
        try:
            result["main_balance"] = float(result["main_balance"])
        except (TypeError, ValueError):
            result["main_balance"] = None
    markets = incoming.get("markets") if isinstance(incoming.get("markets"), dict) else {}
    for name in WALLET_MARKET_NAMES:
        raw = markets.get(name) if isinstance(markets.get(name), dict) else {}
        defaults = _default_wallet_market()
        try:
            budget_cap = max(0.0, min(1_000_000_000_000_000.0, float(raw.get("budget_cap", defaults["budget_cap"]))))
        except (TypeError, ValueError):
            budget_cap = defaults["budget_cap"]
        strategy = str(raw.get("strategy", defaults["strategy"])).lower()
        if strategy not in WALLET_STRATEGIES:
            strategy = defaults["strategy"]
        legacy_auto_entry = bool(raw.get("auto_entry_enabled", raw.get("enabled", False)))
        raw_strategies = raw.get("strategies_enabled")
        if isinstance(raw_strategies, list):
            strategies_enabled = sorted({str(value).lower() for value in raw_strategies if str(value).lower() in WALLET_STRATEGIES})
        else:
            strategies_enabled = [strategy]
        raw_auto_entry_strategies = raw.get("auto_entry_strategies")
        if isinstance(raw_auto_entry_strategies, list):
            auto_entry_strategies = sorted({str(value).lower() for value in raw_auto_entry_strategies
                                            if str(value).lower() in WALLET_STRATEGIES and str(value).lower() in strategies_enabled})
        else:
            auto_entry_strategies = [strategy] if legacy_auto_entry and strategy in strategies_enabled else []
        try:
            wallet_balance = max(0.0, min(1_000_000_000_000_000.0, float(raw.get("wallet_balance", budget_cap))))
        except (TypeError, ValueError):
            wallet_balance = budget_cap
        market: dict[str, Any] = {
            "enabled": bool(raw.get("enabled", False)),
            "auto_entry_enabled": bool(auto_entry_strategies),
            "budget_cap": budget_cap,
            "wallet_balance": wallet_balance,
            "strategy": strategy,
            "strategies_enabled": strategies_enabled,
            "auto_entry_strategies": auto_entry_strategies,
        }
        for key, default in (("auto_discount", 80.0), ("take_profit", 0.3), ("stop_loss", 0.6)):
            try:
                market[key] = max(0.0, min(1_000_000_000_000_000.0, float(raw.get(key, default))))
            except (TypeError, ValueError):
                market[key] = default
        for key in ("auto_discount_mode", "take_profit_mode", "stop_loss_mode"):
            mode = str(raw.get(key, defaults[key])).lower()
            market[key] = mode if mode in {"amount", "percent"} else defaults[key]
        result["markets"][name] = market
    return result


def load_wallet_settings() -> dict[str, Any]:
    try:
        saved = json.loads(WALLET_SETTINGS_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        saved = {}
    return _normalize_wallet_settings(saved)


wallet_settings = load_wallet_settings()


def load_workloads() -> dict[str, dict[str, bool]]:
    try:
        saved = json.loads(WORKLOADS_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        saved = {}
    return {
        group: {key: bool(saved.get(group, {}).get(key, value))
                for key, value in defaults.items()}
        for group, defaults in DEFAULT_WORKLOADS.items()
    }


workloads = load_workloads()
if any(market.get("enabled") for market in wallet_settings.get("markets", {}).values()):
    workloads["sections"]["terminal"] = True
    for market_name, market in wallet_settings["markets"].items():
        if market.get("enabled") and market_name in workloads["instruments"]:
            workloads["instruments"][market_name] = True
    try:
        WORKLOADS_PATH.write_text(json.dumps(workloads, indent=2), encoding="utf-8")
    except OSError:
        pass


def load_trading_settings() -> dict[str, int]:
    try:
        saved = json.loads(TRADING_SETTINGS_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        saved = {}
    result = {}
    for key, default in DEFAULT_TRADING_SETTINGS.items():
        try:
            value = int(saved.get(key, default))
        except (TypeError, ValueError):
            value = default
        allowed = ALLOWED_TRADING_WINDOWS
        if key == "auto_entry_confirmation_seconds":
            allowed = ALLOWED_AUTO_ENTRY_CONFIRMATION_SECONDS
        elif key == "minimum_trade_hold_seconds":
            allowed = ALLOWED_MINIMUM_HOLD_SECONDS
        elif key == "live_strikes_each_side":
            allowed = ALLOWED_LIVE_STRIKE_WINDOWS
        result[key] = value if value in allowed else default
    return result


trading_settings = load_trading_settings()


def load_telegram_settings() -> dict[str, Any]:
    allowed_intervals = (3, 5, 10, 15, 30, 45, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400)
    defaults = {
        "enabled": False, "bot_token": "", "bot_user_id": "", "chat_id": "",
        "live_scan_updates_enabled": False, "live_scan_interval_seconds": 900,
        "live_scan_interval_minutes": 15, "live_scan_chat_id": "",
    }
    try:
        saved = json.loads(TELEGRAM_SETTINGS_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        saved = {}
    try:
        raw_seconds = int(saved.get("live_scan_interval_seconds", int(saved.get("live_scan_interval_minutes", 15) or 15) * 60))
    except (TypeError, ValueError):
        raw_seconds = 900
    interval_seconds = min(allowed_intervals, key=lambda value: abs(value - raw_seconds))
    return {
        "enabled": bool(saved.get("enabled", False)),
        "bot_token": str(saved.get("bot_token", defaults["bot_token"])).strip(),
        "bot_user_id": str(saved.get("bot_user_id", defaults["bot_user_id"])).strip(),
        "chat_id": str(saved.get("chat_id", defaults["chat_id"])).strip(),
        "live_scan_chat_id": str(saved.get("live_scan_chat_id", "")).strip(),
        "live_scan_updates_enabled": bool(saved.get("live_scan_updates_enabled", defaults["live_scan_updates_enabled"])),
        "live_scan_interval_seconds": interval_seconds,
        "live_scan_interval_minutes": max(1, (interval_seconds + 59) // 60),
    }


telegram_settings = load_telegram_settings()


def _parse_telegram_chat_ids(value: Any) -> list[str]:
    """Accept one chat ID or a comma-separated destination list."""
    values = value if isinstance(value, (list, tuple, set)) else str(value or "").split(",")
    result: list[str] = []
    seen: set[str] = set()
    for item in values:
        chat_id = str(item or "").strip()
        if chat_id and chat_id not in seen:
            seen.add(chat_id)
            result.append(chat_id)
    return result


def save_trading_settings(data: dict[str, Any]) -> dict[str, int]:
    global trading_settings
    incoming = data if isinstance(data, dict) else {}
    result = {}
    for key, default in DEFAULT_TRADING_SETTINGS.items():
        try:
            value = int(incoming.get(key, trading_settings.get(key, default)))
        except (TypeError, ValueError):
            value = trading_settings.get(key, default)
        allowed = ALLOWED_TRADING_WINDOWS
        if key == "auto_entry_confirmation_seconds":
            allowed = ALLOWED_AUTO_ENTRY_CONFIRMATION_SECONDS
        elif key == "minimum_trade_hold_seconds":
            allowed = ALLOWED_MINIMUM_HOLD_SECONDS
        elif key == "live_strikes_each_side":
            allowed = ALLOWED_LIVE_STRIKE_WINDOWS
        result[key] = value if value in allowed else default
    with lock:
        trading_settings = result
        try:
            TRADING_SETTINGS_PATH.write_text(json.dumps(result, indent=2), encoding="utf-8")
        except OSError as exc:
            log_event(f"Could not save trading settings: {exc}", "error")
    return dict(trading_settings)


DEFAULT_MIDPOINT_ALERTS = {"enabled": True, "below": 20.0, "above": 30.0, "sound": "chime"}
MIDPOINT_ALERTS_PATH = DATA_DIR / "midpoint_alerts.json"


def load_midpoint_alerts() -> dict[str, Any]:
    try:
        saved = json.loads(MIDPOINT_ALERTS_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        saved = {}
    return {
        "enabled": bool(saved.get("enabled", DEFAULT_MIDPOINT_ALERTS["enabled"])),
        "below": max(0.0, min(100000.0, float(saved.get("below", DEFAULT_MIDPOINT_ALERTS["below"]) or 0))),
        "above": max(0.0, min(100000.0, float(saved.get("above", DEFAULT_MIDPOINT_ALERTS["above"]) or 0))),
        "sound": saved.get("sound") if saved.get("sound") in {"chime", "pulse", "siren", "soft"} else "chime",
    }


midpoint_alerts = load_midpoint_alerts()


def save_midpoint_alerts(data: dict[str, Any]) -> dict[str, Any]:
    global midpoint_alerts
    incoming = data if isinstance(data, dict) else {}
    current = midpoint_alerts
    try:
        below = max(0.0, min(100000.0, float(incoming.get("below", current["below"]))))
        above = max(0.0, min(100000.0, float(incoming.get("above", current["above"]))))
    except (TypeError, ValueError):
        below, above = current["below"], current["above"]
    updated = {
        "enabled": bool(incoming.get("enabled", current["enabled"])),
        "below": below,
        "above": above,
        "sound": incoming.get("sound") if incoming.get("sound") in {"chime", "pulse", "siren", "soft"} else current["sound"],
    }
    with lock:
        midpoint_alerts = updated
        MIDPOINT_ALERTS_PATH.write_text(json.dumps(updated, indent=2), encoding="utf-8")
    return updated


def section_enabled(section: str) -> bool:
    with lock:
        return bool(workloads["sections"].get(section, False))


def instrument_enabled(name: str) -> bool:
    with lock:
        return bool(workloads["instruments"].get(str(name).strip().upper(), False))


def active_market_indices() -> list[dict[str, Any]]:
    if not (section_enabled("terminal") or section_enabled("pnl")):
        return []
    return [item for item in config.get("indices", []) if instrument_enabled(item.get("name", ""))]


@app.before_request
def record_dashboard_activity() -> None:
    global last_dashboard_activity
    with lock:
        last_dashboard_activity = time.monotonic()


def save_config(data: dict[str, Any]) -> None:
    global config
    with lock:
        config = data
        CONFIG_PATH.write_text(json.dumps(config, indent=2))
    refresh_event.set()


def save_workloads(data: dict[str, Any]) -> dict[str, dict[str, bool]]:
    global workloads
    incoming = data if isinstance(data, dict) else {}
    updated = {
        group: {key: bool(incoming.get(group, {}).get(key, current))
                for key, current in defaults.items()}
        for group, defaults in DEFAULT_WORKLOADS.items()
    }
    with lock:
        workloads = updated
        WORKLOADS_PATH.write_text(json.dumps(workloads, indent=2), encoding="utf-8")
    refresh_event.set()
    if scraping_enabled:
        force_scan_event.set()
    return updated


def valid_url(value: str) -> bool:
    parsed = urlparse(value)
    return parsed.scheme in {"http", "https"} and bool(parsed.netloc)


def extract_rows(index: dict[str, Any], strikes_above_below: Optional[int] = None,
                 extra_strikes: Optional[list[str]] = None,
                 only_extra_strikes: bool = False) -> list[dict[str, Any]]:
    """Fetch option chain rows for a configured index.

    For Groww option URLs we use groww_scraper which parses the
    __NEXT_DATA__ JSON embedded in the page -- no browser / Playwright needed.
    For any other URL we fall back to the CSS-selector based HTML scraper.
    """
    url = index.get("url", "").strip()
    name = str(index.get("name", "Index"))

    # -- Groww fast-path ------------------------------------------------------
    configured_strikes = [s for s in index.get("strikes", []) if str(s).strip()]
    is_commodity = "groww.in/commodities/options/" in url
    if "groww.in/options/" in url or is_commodity:
        slug = urlparse(url).path.rstrip("/").rsplit("/", 1)[-1]
        configured_expiry = str(index.get("selected_expiry", "")).strip() or None
        if is_commodity and configured_expiry:
            try:
                if configured_expiry < datetime.now(MARKET_TIMEZONE).date().isoformat():
                    log_event(f"{name}: configured expiry {configured_expiry} has passed; selecting the current Groww expiry", "warning")
                    configured_expiry = None
            except ValueError:
                configured_expiry = None
        try:
            result = _groww_scraper.fetch_option_chain(
                slug, session=_groww_session, strikes_above_below=strikes_above_below,
                expiry=configured_expiry,
                commodity=is_commodity,
                exclude_illiquid=bool(index.get("exclude_illiquid", False)),
                lot_size=index.get("lot_size"),
                extra_strikes=extra_strikes, only_extra_strikes=only_extra_strikes,
                spot_price=state.get("underlying_prices", {}).get(name),
            )
        except Exception as exc:
            raise RuntimeError(f"{name}: Groww scraper failed -- {exc}") from exc

        # Update live spot price in shared state
        spot = result.get("underlying_price", 0)
        if spot:
            with lock:
                state.setdefault("underlying_prices", {})[name] = spot
                state.setdefault("underlying_details", {})[name] = {
                    "price": spot,
                    "day_change": result.get("day_change", 0.0),
                    "day_change_perc": result.get("day_change_perc", 0.0),
                    "prev_close": result.get("prev_close", 0.0),
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                }

        # Update lot size in config so downstream logic uses it
        lot = result.get("lot_size")
        if lot:
            index["lot_size"] = lot

        # Commodity expiries roll over; persist Groww's actual current expiry
        # so the poller's selected-expiry filter stays aligned with the chain.
        actual_expiry = str(result.get("expiry", "")).strip()
        if is_commodity and actual_expiry and actual_expiry != str(index.get("selected_expiry", "")).strip():
            with lock:
                current = next((item for item in config.get("indices", [])
                                if str(item.get("name", "")).upper() == name.upper()), index)
                current["selected_expiry"] = actual_expiry
                parts = urlparse(current.get("url", url))
                query = dict(parse_qsl(parts.query, keep_blank_values=True))
                query["expiry"] = actual_expiry
                if current.get("exclude_illiquid"):
                    query["excludeIlliquid"] = "true"
                current["url"] = urlunparse(parts._replace(query=urlencode(query)))
                index["selected_expiry"] = actual_expiry
                index["url"] = current["url"]
                try:
                    CONFIG_PATH.write_text(json.dumps(config, indent=2), encoding="utf-8")
                    log_event(f"{name}: updated selected expiry to {actual_expiry}")
                except OSError as exc:
                    log_event(f"{name}: could not persist current expiry: {exc}", "warning")

        return result.get("rows", [])

    # -- Legacy CSS-selector scraper ------------------------------------------
    if index.get("browser_rendered"):
        return filter_live_strike_rows(extract_rendered_option_chain(index),
                                       state.get("underlying_prices", {}).get(name, 0),
                                       strikes_above_below, extra_strikes, only_extra_strikes)
    if not valid_url(url):
        raise ValueError(f"{name}: enter a valid http(s) URL")
    response = requests.get(url, timeout=15, headers={"User-Agent": "TradeXOptionsDashboard/1.0"})
    response.raise_for_status()
    soup = BeautifulSoup(response.text, "html.parser")
    quote_selector = str(index.get("underlying_selector", "")).strip()
    quote_node = soup.select_one(quote_selector) if quote_selector else None
    quote_text = quote_node.get_text(" ", strip=True) if quote_node else ""
    underlying = normalize_price(quote_text)
    with lock:
        state.setdefault("underlying_prices", {}).pop(name, None)
        if underlying != "":
            state["underlying_prices"][name] = underlying
    row_selector = index.get("row_selector", "").strip()
    if row_selector:
        candidates = soup.select(row_selector)
    else:
        # Reasonable fallback for static pages: table rows with cells.
        candidates = [row for row in soup.select("table tr") if row.select("td")]
    fields = index.get("selectors", {})
    result = []
    for item in candidates:
        def value(field: str, fallback_index: int) -> str:
            selector = fields.get(field, "").strip()
            if selector:
                node = item.select_one(selector)
                return node.get_text(" ", strip=True) if node else ""
            cells = item.select("td")
            return cells[fallback_index].get_text(" ", strip=True) if len(cells) > fallback_index else ""

        row = {
            "index": name, "expiry": value("expiry", 0), "strike": value("strike", 1),
            "call": normalize_price(value("call", 2)), "put": normalize_price(value("put", 3)),
        }
        if row["strike"] or row["call"] or row["put"]:
            result.append(row)

    return filter_live_strike_rows(result, state.get("underlying_prices", {}).get(name, 0),
                                   strikes_above_below, extra_strikes, only_extra_strikes)


def filter_live_strike_rows(rows: list[dict[str, Any]], spot: Any,
                            strikes_above_below: Optional[int],
                            extra_strikes: Optional[list[str]] = None,
                            only_extra_strikes: bool = False) -> list[dict[str, Any]]:
    if strikes_above_below is None and not only_extra_strikes:
        return rows
    valid = []
    for row in rows:
        try:
            valid.append((float(str(row.get("strike", "")).replace(",", "").replace("₹", "").strip()), row))
        except (ValueError, TypeError):
            continue
    strikes = sorted({strike for strike, _ in valid})
    selected = set()
    for raw in extra_strikes or []:
        try:
            selected.add(float(str(raw).replace(",", "").replace("₹", "").strip()))
        except (ValueError, TypeError):
            pass
    if not only_extra_strikes and strikes:
        try:
            center = float(spot or 0)
        except (ValueError, TypeError):
            center = 0
        if center <= 0:
            center = strikes[len(strikes) // 2]
        atm_idx = min(range(len(strikes)), key=lambda i: abs(strikes[i] - center))
        count = max(0, int(strikes_above_below or 0))
        selected.update(strikes[max(0, atm_idx-count):min(len(strikes), atm_idx+count+1)])
    return [row for strike, row in valid if strike in selected]


def extract_rendered_option_chain(index: dict[str, Any]) -> list[dict[str, Any]]:
    """Read Groww-style option rows after the page's JavaScript has rendered them."""
    try:
        from playwright.sync_api import sync_playwright
    except ImportError as exc:
        raise RuntimeError("Browser mode requires Playwright. Install requirements.txt") from exc
    url = index.get("url", "").strip()
    if not valid_url(url):
        raise ValueError(f"{index.get('name', 'Index')}: enter a valid http(s) URL")
    chosen_expiry = str(index.get("selected_expiry", "")).strip()
    expected_codes: set[str] = set()
    if chosen_expiry:
        try:
            selected_date = datetime.strptime(chosen_expiry, "%Y-%m-%d")
            month_code = "JFMAMJJASOND"[selected_date.month - 1]
            expected_codes = {f"{selected_date:%y}{month_code}{selected_date:%d}", selected_date.strftime("%y%b").upper()}
        except ValueError:
            # A visible text expiry can still be matched against the page's own selected option.
            expected_code = ""

    contracts: dict[tuple[str, str], dict[str, Any]] = {}
    global rendered_browser
    if playwright_runtime is None:
        raise RuntimeError("Browser-rendered polling is not running")
    if rendered_browser is None:
        try:
            state["scan_stage"] = "Launching Chrome"
            # Keep the browser page visible so its live market feed continues
            # updating while the dashboard is open.
            # Use Playwright's managed Chromium so the packaged app does not
            # depend on or launch the user's system Chrome installation.
            rendered_browser = playwright_runtime.chromium.launch(headless=True)
        except Exception as exc:
            raise RuntimeError("Could not launch Chrome for browser-rendered scraping. Install Google Chrome.") from exc
    page = rendered_pages.get(url)
    if page is None or page.is_closed():
        retry_at = rendered_page_retry_at.get(url, 0)
        if time.monotonic() < retry_at:
            detail = rendered_page_errors.get(url, "unknown page load failure")
            raise RuntimeError(f"Groww page retry cooling down ({int(retry_at - time.monotonic()) + 1}s). Last load error: {detail}")
        page = rendered_browser.new_page()
        rendered_pages[url] = page
        try:
            state["scan_stage"] = "Loading Groww page"
            page.goto(url, wait_until="domcontentloaded", timeout=25000)
            # Let Groww finish hydrating its virtualized chain before querying
            # anchors; evaluating during initial React work can stall the page.
            time.sleep(5)
            rendered_page_refresh[url] = time.monotonic()
        except Exception as exc:
            rendered_pages.pop(url, None)
            rendered_page_refresh.pop(url, None)
            rendered_page_retry_at[url] = time.monotonic() + 15
            rendered_page_errors[url] = str(exc)
            page.close()
            raise
    # Groww can leave a separate browser's rendered prices unchanged when its
    # live feed is unavailable. Reload the rendered page to fetch a fresh snapshot.
    # Keep dashboard reads fast, but avoid repeatedly reloading the source site.
    # Its rendered page should receive live updates; reload only as a recovery.
    refresh_interval = SNAPSHOT_INTERVAL_SECONDS
    if time.monotonic() - rendered_page_refresh.get(url, 0) >= refresh_interval:
        try:
            page.reload(wait_until="domcontentloaded", timeout=45000)
            time.sleep(2)
            rendered_page_refresh[url] = time.monotonic()
        except Exception as exc:
            rendered_pages.pop(url, None)
            rendered_page_refresh.pop(url, None)
            rendered_page_retry_at[url] = time.monotonic() + 15
            rendered_page_errors[url] = str(exc)
            page.close()
            raise
    try:
        state["scan_stage"] = "Reading rendered option links"
        # Reuse the live page so its WebSocket updates continue; each cycle only reads rendered text.
        # Avoid Playwright's :visible check: some Chrome sessions report the
        # virtualized chain as hidden even while rendered text is available.
        # Navigation links contain no price and are discarded below.
        links = page.evaluate(
            """() => Array.from(document.querySelectorAll('a[href*="/options/"]'),
                a => ({href: a.getAttribute('href'), text: a.textContent || ''}))"""
        )
        selector = str(index.get("underlying_selector", "")).strip()
        symbol = re.sub(r"[^A-Z0-9]", "", str(index.get("name", "")).upper())
        exchange = "BSE" if "bse" in urlparse(url).path.casefold() else "NSE"
        with lock:
            state.setdefault("underlying_prices", {}).pop(str(index.get("name", "")), None)
        page_data = page.evaluate("""async ({selector, symbol, exchange}) => {
          const node = selector ? document.querySelector(selector) : null;
          let quote = node ? (node.textContent || '') : '';
          if (!quote) {
            try {
              const path = `/v1/api/stocks_data/v1/accord_points/exchange/${exchange}/segment/CASH/latest_indices_ohlc/${encodeURIComponent(symbol)}`;
              const data = await (await fetch(path)).json();
              quote = data.value ?? data.indexIndicativePrice ?? '';
            } catch (_) {}
          }
          const text = document.body ? document.body.innerText : '';
          const expiry = text.match(/\\b(\\d{1,2})\\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\\b/i);
          return {quote, expiry: expiry ? expiry[0] : ''};
        }""", {"selector": selector, "symbol": symbol, "exchange": exchange})
        quote_text = page_data.get("quote", "")
        underlying = normalize_price(quote_text)
        if underlying != "":
            with lock:
                state.setdefault("underlying_prices", {})[str(index.get("name", ""))] = underlying
        visible_expiry = str(page_data.get("expiry", ""))
        state["scan_stage"] = f"Parsing {len(links)} rendered links"
    except Exception as exc:
        rendered_pages.pop(url, None)
        rendered_page_retry_at[url] = time.monotonic() + 15
        rendered_page_errors[url] = str(exc)
        page.close()
        raise

    for link in links:
        href = str(link.get("href", ""))
        ticker = href.rstrip("/").rsplit("/", 1)[-1].upper()
        compact = re.search(r"(\d{2})([A-Z])(\d{2})(\d+)(CE|PE)$", ticker)
        monthly = re.search(r"(\d{2})([A-Z]{3})(\d+)(CE|PE)$", ticker)
        if compact:
            yy, month_letter, day, strike, side = compact.groups()
            code = f"{yy}{month_letter}{day}"
        elif monthly:
            yy, month_name, strike, side = monthly.groups()
            code = f"{yy}{month_name}"
        else:
            continue
        if expected_codes and code not in expected_codes:
            continue
        # The current page can expose multiple expiries; use the chosen ISO date when available.
        expiry = chosen_expiry or code
        if not chosen_expiry and monthly:
            visible_date = re.fullmatch(r"(\d{1,2})\s+([A-Za-z]{3})", visible_expiry)
            if visible_date and visible_date.group(2).upper() == month_name:
                expiry = f"20{yy}-{datetime.strptime(month_name, '%b').month:02d}-{int(visible_date.group(1)):02d}"
        price = re.search(r"₹\s*([\d,]+(?:\.\d+)?)", str(link.get("text", "")))
        normalized_strike = exact_strike(strike)
        key = (expiry, normalized_strike)
        row = contracts.setdefault(key, {"index": index.get("name", ""), "expiry": expiry,
                                         "strike": strike, "call": "", "put": "", "chart_urls": {}})
        row["chart_urls"][side] = urljoin("https://groww.in", href)
        if price:
            row["call" if side == "CE" else "put"] = normalize_price(price.group(1))
    # Use the live LTP values already rendered beside each contract on the
    # option-chain page. Historical chart OCR remains available through the
    # existing chart analyzer page and is not invoked for every chain row.
    return [contract for contract in contracts.values()
            if contract.get("call") not in ("", None) or contract.get("put") not in ("", None)]


def exact_strike(raw: str) -> str:
    # Normalize numeric formatting while preserving non-numeric source values.
    try:
        return format(float(raw.replace(",", "").replace("₹", "").strip()), "g")
    except ValueError:
        return " ".join(raw.casefold().split())


def normalize_price(raw: Any) -> Any:
    """Return parsed option premiums as numbers without currency symbols."""
    text = str(raw or "").replace("₹", "").replace(",", "").strip()
    match = re.search(r"-?\d+(?:\.\d+)?", text)
    if not match:
        return ""
    number = float(match.group(0))
    return int(number) if number.is_integer() else number


def remember_option_price(index_name: str, expiry: str, strike: Any, side: str,
                          raw_price: Any, observed_at: Optional[str] = None,
                          source: str = "option_chain") -> None:
    price = normalize_price(raw_price)
    if not isinstance(price, (int, float)) or price <= 0:
        return
    normalized = exact_strike(str(strike))
    key = "|".join((str(index_name), str(expiry), normalized, side.upper()))
    with lock:
        item = state.setdefault("last_option_prices", {}).setdefault(key, {
            "index": str(index_name), "expiry": str(expiry), "strike": normalized, "side": side.upper(),
        })
        if item.get("source") == "option_chain" and source == "chart_hover":
            return
        item.update(price=price, observed_at=observed_at or datetime.now(timezone.utc).isoformat(), source=source)


def make_wide_snapshot(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Collapse one captured chain into Time + one premium column per contract."""
    snapshot: dict[str, Any] = {"Time": rows[0].get("snapshot_time", "") if rows else ""}
    expiry_counts: dict[str, set[str]] = {}
    for row in rows:
        expiry_counts.setdefault(str(row.get("index", "")).upper(), set()).add(str(row.get("expiry", "")))
    for row in rows:
        parts = [str(row.get(key, "")).strip() for key in ("index", "strike") if row.get(key, "")]
        if len(expiry_counts.get(str(row.get("index", "")).upper(), ())) > 1 and row.get("expiry"):
            parts.insert(1, str(row["expiry"]).strip())
        root = " ".join(parts).upper()
        for side, field in (("CE", "call"), ("PE", "put")):
            value = row.get(field, "")
            snapshot[f"{root} {side}"] = value if value not in (None, "") else "NA"
    return snapshot


def push_to_sheets(rows: list[dict[str, Any]], sheet_cfg: Optional[dict[str, Any]] = None) -> None:
    if not rows:
        raise ValueError("No matching price rows were found to publish")
    push_wide_rows_to_sheets([make_wide_snapshot(rows)], sheet_cfg)


def push_wide_rows_to_sheets(wide_rows: list[dict[str, Any]], sheet_cfg: Optional[dict[str, Any]] = None,
                             deduplicate: bool = False) -> int:
    sheet_cfg = sheet_cfg or config.get("sheets", {})
    if not sheet_cfg.get("enabled"):
        return 0
    try:
        missing = [key for key in ("credentials_file", "spreadsheet_id", "worksheet") if not str(sheet_cfg.get(key, "")).strip()]
        if missing:
            raise ValueError("Missing Sheets setting(s): " + ", ".join(missing))
        credentials_file = Path(sheet_cfg["credentials_file"]).expanduser()
        if not credentials_file.is_file():
            raise FileNotFoundError(f"Service account JSON file not found: {credentials_file}")
        if not wide_rows:
            raise ValueError("No matching price rows were found to publish")
        import gspread
        from google.oauth2.service_account import Credentials
        creds = Credentials.from_service_account_file(str(credentials_file), scopes=["https://www.googleapis.com/auth/spreadsheets"])
        client = gspread.authorize(creds)
        worksheet = client.open_by_key(sheet_cfg["spreadsheet_id"]).worksheet(sheet_cfg["worksheet"])
        # Store each trading date as a compact block: date/contract headings in
        # the first row, then one HH:MM timestamp per row below it.
        def parse_timestamp(value: Any) -> tuple[str, str]:
            raw = str(value or "").strip()
            for fmt in ("%Y-%m-%d %I:%M %p", "%Y-%m-%d %H:%M", "%Y-%m-%dT%H:%M:%S%z"):
                try:
                    parsed = datetime.strptime(raw, fmt)
                    return parsed.strftime("%Y-%m-%d"), parsed.strftime("%H:%M")
                except ValueError:
                    continue
            raise ValueError(f"Unrecognized snapshot time: {raw}")

        def contract_name(value: Any) -> str:
            name = " ".join(str(value).strip().split())
            if name.upper().startswith("SENSEX "):
                name = name[7:].strip()
            return name

        # date -> time -> contract -> numeric premium; load current values once
        # so retries and live snapshots update existing minute rows in place.
        day_values: dict[str, dict[str, dict[str, Any]]] = {}
        day_contracts: dict[str, set[str]] = {}
        existing = worksheet.get_all_values()
        legacy_headers: list[str] = []
        if existing and existing[0] and existing[0][0].strip().casefold() == "time":
            legacy_headers = [contract_name(v) for v in existing[0][1:] if v.strip()]
            for values in existing[1:]:
                if not values or not values[0].strip():
                    continue
                try:
                    day, minute = parse_timestamp(values[0])
                except ValueError:
                    continue
                day_values.setdefault(day, {}).setdefault(minute, {})
                day_contracts.setdefault(day, set()).update(legacy_headers)
                for i, header in enumerate(legacy_headers, start=1):
                    if i < len(values) and values[i] != "":
                        day_values[day][minute][header] = values[i]
        else:
            # Read the new date-block format to merge newly discovered strikes.
            row = 0
            while row < len(existing):
                values = existing[row]
                if values and re.fullmatch(r"\d{4}-\d{2}-\d{2}", values[0].strip()):
                    day = values[0].strip()
                    headers = [contract_name(v) for v in values[1:] if v.strip()]
                    day_contracts.setdefault(day, set()).update(headers)
                    row += 1
                    while row < len(existing) and (not existing[row] or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", existing[row][0].strip())):
                        vals = existing[row]
                        if vals and re.fullmatch(r"\d{2}:\d{2}", vals[0].strip()):
                            minute = vals[0].strip()
                            day_values.setdefault(day, {}).setdefault(minute, {})
                            for i, header in enumerate(headers, start=1):
                                if i < len(vals) and vals[i] != "":
                                    day_values[day][minute][header] = vals[i]
                        row += 1
                    continue
                row += 1

        incoming_minutes: set[tuple[str, str]] = set()
        for record in wide_rows:
            day, minute = parse_timestamp(record.get("Time", ""))
            incoming_minutes.add((day, minute))
            day_values.setdefault(day, {}).setdefault(minute, {})
            day_contracts.setdefault(day, set())
            for key, value in record.items():
                if key == "Time" or not str(key).upper().endswith((" CE", " PE")):
                    continue
                header = contract_name(key)
                day_contracts[day].add(header)
                if value != "":
                    day_values[day][minute][header] = "NA" if str(value).strip().upper() == "NA" else normalize_price(value)

        output: list[list[Any]] = []
        for day in sorted(day_values):
            headers = sorted(day_contracts.get(day, set()), key=lambda s: (int(s.split()[0]) if s.split() and s.split()[0].isdigit() else 10**12, s))
            output.append([day, *headers])
            for minute in sorted(day_values[day]):
                values = day_values[day][minute]
                output.append([minute, *[values.get(header, "") for header in headers]])
        if not output:
            return 0
        needed_cols = max(len(row) for row in output)
        if worksheet.col_count < needed_cols:
            worksheet.add_cols(needed_cols - worksheet.col_count)
        worksheet.update(values=output, range_name="A1", value_input_option="RAW")
        return len(incoming_minutes)
    except Exception as exc:  # report configuration/API failures on dashboard
        raise RuntimeError(f"Google Sheets: {exc}") from exc


def poll_once() -> None:
    found: list[dict[str, Any]] = []
    history_found: list[dict[str, Any]] = []
    errors = []
    source_row_count = 0
    snapshot_time = datetime.now().astimezone().strftime("%Y-%m-%d %I:%M %p")
    log_event("Live scan started")
    indices = active_market_indices()
    with lock:
        strikes_each_side = int(trading_settings.get("live_strikes_each_side", 3))
    if not indices:
        with lock:
            state.update(rows=[], option_chain_rows=[], underlying_prices={}, underlying_details={},
                         scanning=False, running=False, scan_stage="No market data services are enabled")
        return

    def fetch_one_index(idx: dict[str, Any]):
        try:
            # Every live scan reads only the configured ATM window. Position
            # legs outside this window are not fetched.
            return idx, extract_rows(idx, strikes_above_below=strikes_each_side), None
        except Exception as exc:
            return idx, [], exc

    def process_batch(index: dict[str, Any], rows: list[dict[str, Any]], exc: Optional[Exception]) -> None:
        nonlocal source_row_count
        if exc is not None:
            errors.append(str(exc))
            log_event(f"{index.get('name', 'Index')} scan failed: {exc}", "error")
            return
        try:
            state["scan_stage"] = f"Processing {index.get('name', 'index')}"
            for quote in rows:
                for side in ("CE", "PE"):
                    value = quote.get("call" if side == "CE" else "put")
                    remember_option_price(quote.get("index", index.get("name", "")), quote.get("expiry", ""),
                                          quote.get("strike", ""), side, value)
            log_event(f"{index.get('name', 'Index')}: read {len(rows)} source rows")
            source_row_count += len(rows)
            selected = {exact_strike(str(s)) for s in index.get("strikes", []) if str(s).strip()}
            expiry = str(index.get("selected_expiry", "")).strip()
            market_history = []
            market_found = []
            for row in rows:
                if expiry and row["expiry"].strip() != expiry:
                    continue
                historical_row = {**row, "snapshot_time": snapshot_time}
                history_found.append(historical_row)
                market_history.append(historical_row)
                if selected and exact_strike(row["strike"]) not in selected:
                    continue
                found.append(historical_row)
                market_found.append(historical_row)
            # Publish a completed market batch immediately; a slow response
            # from another market no longer holds these prices back.
            market_name = str(index.get("name", "")).strip().upper()
            with lock:
                state["rows"] = [row for row in state.get("rows", [])
                                 if str(row.get("index", "")).strip().upper() != market_name] + market_found
                state["option_chain_rows"] = [row for row in state.get("option_chain_rows", [])
                                               if str(row.get("index", "")).strip().upper() != market_name] + market_history
                state["last_update"] = datetime.now(timezone.utc).isoformat()
        except Exception as exc:
            errors.append(str(exc))
            log_event(f"{index.get('name', 'Index')} scan failed: {exc}", "error")

    if len(indices) > 1:
        with ThreadPoolExecutor(max_workers=min(4, len(indices))) as executor:
            futures = [executor.submit(fetch_one_index, idx) for idx in indices]
            for future in as_completed(futures):
                process_batch(*future.result())
    else:
        process_batch(*fetch_one_index(indices[0]))
    # This destination is dedicated to SENSEX. Other configured indices may
    # still appear on the dashboard, but must never be appended to this sheet.
    sensex_history = [row for row in history_found
                      if str(row.get("index", "")).strip().casefold() == "sensex"]
    if sensex_history and config.get("sheets", {}).get("enabled"):
        # Keep only the newest snapshot if the Sheets API is slower than the scan rate.
        payload = (sensex_history, json.loads(json.dumps(config["sheets"])))
        try:
            sheets_queue.put_nowait(payload)
            log_event(f"Queued {len(sensex_history)} SENSEX rows for Google Sheets")
        except queue.Full:
            try:
                sheets_queue.get_nowait()
                sheets_queue.task_done()
            except queue.Empty:
                pass
            try:
                sheets_queue.put_nowait(payload)
                log_event(f"Replaced pending Sheets snapshot with latest {len(sensex_history)} SENSEX rows", "warning")
            except queue.Full:
                log_event("Could not queue snapshot for Google Sheets", "error")
    with lock:
        # Keep the last successful snapshot during a source outage. Its timestamp
        # remains unchanged so the dashboard can show that the data is stale.
        if found or not errors:
            state["rows"] = found
            state["option_chain_rows"] = history_found
            state["full_chain_expiries"] = {}
            state["option_chain_complete"] = False
            state["last_update"] = datetime.now(timezone.utc).isoformat()
            save_last_snapshot(state["rows"], state.get("underlying_prices", {}), state["last_update"], state.get("option_chain_rows", []))
        state["last_attempt"] = datetime.now(timezone.utc).isoformat()
        state["source_rows"] = source_row_count
        state["matched_rows"] = len(found)
        state["scan_stage"] = "Updating Google Sheets" if found and config.get("sheets", {}).get("enabled") else "Idle"
        if errors:
            state["error"] = " · ".join(errors)
        elif not found and config.get("indices"):
            state["error"] = ("No price contracts were parsed from the source page" if not source_row_count
                               else "No rows matched the selected expiry")
        else:
            state["error"] = None
    if errors:
        log_event(f"Scan finished with errors; {source_row_count} source rows, {len(found)} matched", "error")
    elif not source_row_count and config.get("indices"):
        log_event("Scan finished, but no price contracts were parsed", "warning")
    else:
        log_event(f"Scan finished: {source_row_count} source rows, {len(found)} matched")


def run_offhours_chart_history(session_date: str) -> None:
    """Backfill minute readings from every SENSEX contract chart after hours."""
    def full_minute_grid() -> list[dict[str, Any]]:
        date = datetime.strptime(session_date, "%Y-%m-%d").date()
        start = datetime.combine(date, MARKET_START)
        end = datetime.combine(date, MARKET_END)
        columns = list(dict.fromkeys(job["column"] for job in offhours_history.get("jobs", [])))
        rows = []
        minute = start
        while minute <= end:
            stamp = minute.strftime("%I:%M %p")
            row: dict[str, Any] = {"Time": f"{session_date} {stamp}"}
            row.update({column: "NA" for column in columns})
            row.update(offhours_history.get("wide_by_time", {}).get(stamp, {}))
            rows.append(row)
            minute += timedelta(minutes=1)
        return rows

    if offhours_history["session_date"] != session_date:
        jobs_by_url: dict[str, dict[str, str]] = {}
        try:
            for index in config.get("indices", []):
                if str(index.get("name", "")).strip().casefold() != "sensex":
                    continue
                chart_seed = str(index.get("history_chart_url", "")).strip()
                if chart_seed:
                    jobs_by_url[chart_seed] = {"url": chart_seed, "expiry": ""}
                chain_rows = extract_rows(index)
                for quote in chain_rows:
                    for side in ("CE", "PE"):
                        value = quote.get("call" if side == "CE" else "put")
                        remember_option_price(quote.get("index", index.get("name", "SENSEX")), quote.get("expiry", ""),
                                              quote.get("strike", ""), side, value)
                discovered_links = 0
                for row in chain_rows:
                    for side, url in row.get("chart_urls", {}).items():
                        if url:
                            jobs_by_url[url] = {"url": url, "expiry": str(row.get("expiry", ""))}
                            discovered_links += 1
                log_event(f"SENSEX chain scan found {len(chain_rows)} contracts and {discovered_links} chart links")
        except Exception as exc:
            log_event(f"Could not discover SENSEX option charts for history: {exc}", "error")
            with lock:
                state["error"] = str(exc)
                state["scanning"] = False
            return
        expiry_codes = {parse_instrument(job["url"]).get("expiry_code") for job in jobs_by_url.values()}
        multiple_expiries = len(expiry_codes) > 1
        jobs = []
        for url, job in jobs_by_url.items():
            instrument = parse_instrument(url)
            if not instrument.get("strike") or instrument.get("option_type") not in {"CE", "PE"}:
                continue
            label_parts = ["SENSEX"]
            if multiple_expiries and instrument.get("expiry_code"):
                label_parts.append(str(instrument["expiry_code"]))
            label_parts.extend((str(instrument["strike"]), str(instrument["option_type"])))
            jobs.append({"url": url, "column": " ".join(label_parts)})
        offhours_history.update(session_date=session_date, jobs=jobs, position=0,
                                wide_by_time={}, complete=False, retry_jobs=[], retries_scheduled=False,
                                completed_count=0)
        log_event(f"Discovered {len(jobs)} SENSEX option charts for {session_date} history")
        if not jobs:
            log_event("No contract chart links were available for off-hours history", "warning")
            return

    jobs = offhours_history["jobs"]
    total = len(jobs)
    def analyze_chart_job(job: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any], list[dict[str, Any]], Optional[str]]:
        worker_code = (
            "import json,sys; from chart_analyzer import analyze_url; "
            "a,r=analyze_url(sys.argv[1],'1D'); print(json.dumps({'analysis':a,'rows':r}))"
        )
        worker_env = dict(os.environ)
        worker_env["PYTHONPYCACHEPREFIX"] = "/tmp/webscraper-pycache"
        try:
            completed = subprocess.run(
                [sys.executable, "-c", worker_code, job["url"]], cwd=str(PROJECT_ROOT),
                env=worker_env, capture_output=True, text=True, timeout=150,
            )
            if completed.returncode:
                raise RuntimeError(completed.stderr.strip()[-1200:] or "Chart worker exited unsuccessfully")
            result = json.loads(completed.stdout)
            return job, result["analysis"], result["rows"], None
        except Exception as exc:
            return job, {}, [], str(exc)

    completed_count = int(offhours_history.get("completed_count", 0))
    last_chart_launch = 0.0
    with ThreadPoolExecutor(max_workers=3, thread_name_prefix="sensex-chart") as executor:
        while offhours_history["position"] < total:
            local_now = datetime.now(MARKET_TIMEZONE)
            if MARKET_START <= local_now.time().replace(tzinfo=None) <= MARKET_END:
                log_event("Pausing chart-history extraction for live market collection")
                return
            with lock:
                if not scraping_enabled:
                    return
                state["scanning"] = True
            batch = []
            while len(batch) < 3 and offhours_history["position"] < total:
                if last_chart_launch and time.monotonic() - last_chart_launch < 1.1:
                    time.sleep(1.1 - (time.monotonic() - last_chart_launch))
                index = offhours_history["position"]
                job = jobs[index]
                offhours_history["position"] += 1
                batch.append((index, executor.submit(analyze_chart_job, job)))
                last_chart_launch = time.monotonic()
            future_indices = {future: index for index, future in batch}
            for future in as_completed(future_indices):
                index = future_indices[future]
                job, analysis, points, error = future.result()
                recovered = False
                accepted = 0
                if error:
                    log_event(f"Chart {index + 1}/{total} failed: {error}", "error")
                elif analysis.get("prices_exact"):
                    for point in points:
                        stamp = str(point.get("timestamp", ""))
                        try:
                            minute = datetime.strptime(stamp, "%I:%M %p").time()
                        except ValueError:
                            continue
                        if not (MARKET_START <= minute <= MARKET_END):
                            continue
                        row = offhours_history["wide_by_time"].setdefault(
                            stamp, {"Time": f"{session_date} {stamp}"})
                        row[job["column"]] = normalize_price(point.get("estimated_premium"))
                        instrument = parse_instrument(job["url"])
                        remember_option_price("SENSEX", job.get("expiry") or instrument.get("expiry_code", ""),
                                              instrument.get("strike", ""), instrument.get("option_type", ""),
                                              point.get("estimated_premium"), datetime.strptime(f"{session_date} {stamp}", "%Y-%m-%d %I:%M %p").replace(tzinfo=MARKET_TIMEZONE).isoformat(), "chart_hover")
                        accepted += 1
                    recovered = accepted > 0
                    if recovered:
                        log_event(f"Chart {index + 1}/{total}: {job['column']} · {accepted} minute prices")
                    else:
                        log_event(f"Chart {index + 1}/{total}: no exact minute prices recovered", "warning")
                else:
                    log_event(f"Chart {index + 1}/{total}: no exact minute prices recovered", "warning")

                attempt = int(job.get("attempt", 0))
                if not recovered and attempt == 0:
                    offhours_history.setdefault("retry_jobs", []).append({**job, "attempt": 1})
                elif not recovered:
                    log_event(f"Final retry gave no exact minute prices for {job['column']}; continuing", "warning")

                completed_count += 1
                offhours_history["completed_count"] = completed_count
                with lock:
                    state["scan_stage"] = f"Chart history {completed_count}/{total}"

                # Publish completed readings as they arrive. Sheets writes stay
                # serialized by the one-minute writer queue.
                if offhours_history["wide_by_time"]:
                    snapshot = full_minute_grid()
                    payload = ({HISTORICAL_WIDE_ROWS_KEY: snapshot}, json.loads(json.dumps(config["sheets"])))
                    try:
                        sheets_queue.put_nowait(payload)
                    except queue.Full:
                        try:
                            sheets_queue.get_nowait()
                            sheets_queue.task_done()
                        except queue.Empty:
                            pass
                        try:
                            sheets_queue.put_nowait(payload)
                        except queue.Full:
                            log_event("Google Sheets is busy; the next chart checkpoint will retry the upload", "warning")

    # Give contracts with timeouts or empty tooltips one fresh page attempt.
    if offhours_history.get("retry_jobs") and not offhours_history.get("retries_scheduled"):
        retries = offhours_history.pop("retry_jobs")
        offhours_history["retries_scheduled"] = True
        jobs.extend(retries)
        total = len(jobs)
        log_event(f"Retrying {len(retries)} charts that timed out or had no exact minute readings")
        while offhours_history["position"] < total:
            # Re-enter this routine's chart loop without re-discovering links.
            run_offhours_chart_history(session_date)
            return

    if offhours_history["complete"]:
        return
    wide_rows = full_minute_grid()
    if not offhours_history["wide_by_time"]:
        log_event("Off-hours chart pass finished without exact minute prices; all cells will be marked NA", "warning")
    payload = ({HISTORICAL_WIDE_ROWS_KEY: wide_rows}, json.loads(json.dumps(config["sheets"])))
    try:
        sheets_queue.put_nowait(payload)
        offhours_history["complete"] = True
        log_event(f"Queued {len(wide_rows)} historical SENSEX minute rows for Google Sheets")
    except queue.Full:
        log_event("Historical SENSEX rows could not be queued because Google Sheets is busy", "error")
    with lock:
        state["scanning"] = False
        state["scan_stage"] = "Waiting for market window (9:15 AM–3:39 PM IST)"


def poll_loop() -> None:
    global playwright_runtime, rendered_browser
    last_scan_started = 0.0
    market_window_active: Optional[bool] = None
    try:
        from playwright.sync_api import sync_playwright
        with sync_playwright() as playwright:
            playwright_runtime = playwright
            while not stop_event.is_set():
                with lock:
                    enabled = scraping_enabled
                if not enabled:
                    # Playwright objects stay on this worker thread. Closing the
                    # browser here closes every visible source tab safely.
                    if rendered_browser is not None:
                        try:
                            rendered_browser.close()
                        except Exception:
                            pass
                        rendered_browser = None
                    rendered_pages.clear()
                    rendered_page_refresh.clear()
                    rendered_page_retry_at.clear()
                    rendered_page_errors.clear()
                    last_scan_started = 0.0
                    market_window_active = None
                    with lock:
                        state["scanning"] = False
                    refresh_event.wait(0.5)
                    refresh_event.clear()
                    continue
                if not active_market_indices():
                    with lock:
                        state.update(rows=[], option_chain_rows=[], underlying_prices={}, underlying_details={},
                                     scanning=False, running=False, scan_stage="No market data services are enabled")
                    refresh_event.wait(1.0)
                    refresh_event.clear()
                    continue
                local_now = datetime.now(MARKET_TIMEZONE)
                inside_market_window = MARKET_START <= local_now.time().replace(tzinfo=None) <= MARKET_END
                if market_window_active is None or market_window_active != inside_market_window:
                    market_window_active = inside_market_window
                    if inside_market_window:
                        log_event("Market collection window opened (09:15–15:39 IST)")
                        with lock:
                            state["scan_stage"] = "Idle"
                    else:
                        log_event("Outside market collection window; waiting until 09:15 IST")
                        with lock:
                            state["scanning"] = False
                            state["scan_stage"] = "Waiting for market window (9:15 AM–3:39 PM IST)"
                if not inside_market_window:
                    # Keep MCX option quotes on the configured live cadence after
                    # the equity session. The scan itself remains sequential, with
                    # a two-second floor to avoid hammering the public quote source.
                    force_scan_event.clear()
                    with lock:
                        state["scanning"] = True
                        state["running"] = True
                    try:
                        poll_once()
                    except Exception as exc:
                        log_event(f"Option chain poll failed: {exc}", "error")
                    finally:
                        with lock:
                            state["scanning"] = False
                    session_day = local_now.date()
                    if local_now.weekday() >= 5 or local_now.time().replace(tzinfo=None) < MARKET_START:
                        session_day -= timedelta(days=1)
                        while session_day.weekday() >= 5:
                            session_day -= timedelta(days=1)
                    # SENSEX chart backfill is CPU/network heavy and uses this
                    # same worker. Do not let it starve MCX quote polling while
                    # Gold/Silver options are trading after the equity close.
                    mcx_session_active = (
                        local_now.weekday() < 5
                        and MCX_START <= local_now.time().replace(tzinfo=None) <= MCX_END
                    )
                    if section_enabled("pnl") and instrument_enabled("SENSEX") and not mcx_session_active:
                        run_offhours_chart_history(session_day.isoformat())
                    elif mcx_session_active:
                        with lock:
                            state["scanning"] = False
                            state["scan_stage"] = "Refreshing MCX options (market open)"
                        # No deliberate quote interval while the MCX session is open;
                        # the next scan starts as soon as this fetch completes.
                    else:
                        # Keep the live feed polling immediately when the scraper
                        # is enabled, even outside the standard market windows.
                        pass
                    refresh_event.clear()
                    continue
                # No configured delay between scans while the main market is open.
                force_scan_event.clear()
                last_scan_started = time.monotonic()
                with lock:
                    state["scanning"] = True
                    state["running"] = True
                log_event("Scraper worker is running")
                poll_once()
                with lock:
                    state["scanning"] = False
                    enabled = scraping_enabled
                if not enabled:
                    continue
    except Exception as exc:
        with lock:
            state["error"] = str(exc)
            state["running"] = False
        log_event(f"Scraper worker stopped: {exc}", "error")
    finally:
        with lock:
            state["running"] = False
            state["scanning"] = False
        log_event("Scraper worker exited")
        if rendered_browser is not None:
            try:
                rendered_browser.close()
            except Exception:
                # The idle dashboard shutdown may already have stopped Playwright.
                pass
        rendered_browser = None
        rendered_pages.clear()
        rendered_page_refresh.clear()
        rendered_page_retry_at.clear()
        rendered_page_errors.clear()
        playwright_runtime = None


def sheets_loop() -> None:
    last_write = 0.0
    last_payload = None
    while not stop_event.is_set():
        try:
            rows, sheet_cfg = sheets_queue.get(timeout=0.5)
        except queue.Empty:
            continue
        try:
            # Keep one batch append per minute and only the newest waiting snapshot.
            delay = max(3.0 if last_write == 0 else 0.0,
                        last_write + SHEETS_MIN_WRITE_INTERVAL_SECONDS - time.monotonic())
            with lock:
                state["sheets_pending"] = True
                state["sheets_write_started"] = False
                state["sheets_wait_started_at"] = time.time()
                state["sheets_wait_seconds"] = delay
                state["sheets_next_write_at"] = time.time() + delay
            stop_event.wait(delay)
            while True:
                try:
                    rows, sheet_cfg = sheets_queue.get_nowait()
                    sheets_queue.task_done()
                except queue.Empty:
                    break
            if (rows, sheet_cfg) == last_payload:
                with lock:
                    state["sheets_pending"] = False
                    state["sheets_next_write_at"] = None
                continue
            with lock:
                state["sheets_write_started"] = True
            if isinstance(rows, dict) and HISTORICAL_WIDE_ROWS_KEY in rows:
                wide_rows = rows[HISTORICAL_WIDE_ROWS_KEY]
                written = push_wide_rows_to_sheets(wide_rows, sheet_cfg, deduplicate=True)
                unit = "historical minute rows"
            else:
                push_to_sheets(rows, sheet_cfg)
                written = len(rows)
                unit = "contracts"
            last_write = time.monotonic()
            last_payload = (rows, sheet_cfg)
            with lock:
                state["sheets_error"] = None
                state["sheets_last_write"] = datetime.now(timezone.utc).isoformat()
                state["sheets_rows_written"] = written
                state["sheets_pending"] = False
                state["sheets_write_started"] = False
                state["sheets_next_write_at"] = None
            log_event(f"Google Sheets updated successfully ({written} {unit})")
        except Exception as exc:
            with lock:
                state["sheets_error"] = str(exc)
                state["sheets_pending"] = False
                state["sheets_write_started"] = False
                state["sheets_next_write_at"] = None
            log_event(f"Google Sheets write failed: {exc}", "error")
            # Keep a local diagnostic trail for failures that happen between dashboard polls.
            try:
                with open(DATA_DIR / "tradex.log", "a", encoding="utf-8") as log:
                    log.write(f"{datetime.now(timezone.utc).isoformat()} Sheets write failed: {exc}\n")
            except OSError:
                pass
        finally:
            sheets_queue.task_done()


def load_template(filename: str) -> str:
    path = PROJECT_ROOT / "templates" / filename
    if path.is_file():
        return path.read_text(encoding="utf-8")
    return ""

PAGE = load_template("index.html")
CHART_PAGE = load_template("chart.html")


@app.get("/")
def home():
    html = load_template("index.html") or PAGE
    from flask import Response
    return Response(html, mimetype="text/html")


@app.get("/favicon.ico")
def favicon():
    from flask import Response
    icon = PROJECT_ROOT / "static" / "images" / "tradex-pro-favicon-32.png"
    if not icon.is_file():
        return "", 404
    return Response(icon.read_bytes(), mimetype="image/png", headers={"Cache-Control": "no-cache"})


@app.get("/chart")
def chart_page():
    html = load_template("chart.html") or CHART_PAGE
    from flask import Response
    return Response(html, mimetype="text/html")


@app.get("/static/<path:filename>")
def serve_static(filename: str):
    target = (PROJECT_ROOT / "static" / filename).resolve()
    base_static = (PROJECT_ROOT / "static").resolve()
    if not target.is_relative_to(base_static) or not target.is_file():
        from flask import Response
        return Response("Not Found", status=404, mimetype="text/plain")
    mime = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
    from flask import Response
    return Response(target.read_bytes(), mimetype=mime)


@app.get("/api/ta/market")
def technical_market_api():
    if not section_enabled("technical"):
        return jsonify(error="Turn on the Technical Analysis workload to fetch analysis."), 409
    try:
        symbol = str(request.args.get("symbol", "XAUUSDT")).upper()
        timeframe = str(request.args.get("timeframe", "15m")).lower()
        result = dict(analyze_technical_market(str(TRADES_DB_PATH), symbol, timeframe))
        threading.Thread(target=warm_multi_timeframe, args=(str(TRADES_DB_PATH), symbol),
                         daemon=True, name=f"ta-history-{symbol}").start()
        threading.Thread(target=warm_long_history, args=(str(TRADES_DB_PATH), symbol),
                         daemon=True, name=f"ta-long-history-{symbol}").start()
        result["historical_context"] = get_long_term_context(str(TRADES_DB_PATH), symbol)
        result["timeframes_ready"] = _technical_timeframes_ready(symbol)
        result["timeframe_biases"] = get_timeframe_biases(str(TRADES_DB_PATH), symbol)
        mode = str(request.args.get("mode", "complete")).lower()
        result["intelligence"] = build_market_intelligence(str(TRADES_DB_PATH), result, mode)
        response = jsonify(result)
        response.headers["Access-Control-Allow-Origin"] = "*"
        return response
    except Exception as exc:
        return jsonify(error=str(exc)), 400


@app.get("/api/ta/price")
def technical_live_price_api():
    if not section_enabled("technical"):
        return jsonify(error="Turn on the Technical Analysis workload to fetch live prices."), 409
    try:
        symbol = str(request.args.get("symbol", "XAUUSDT")).upper()
        response = jsonify(get_technical_live_price(symbol))
        response.headers["Access-Control-Allow-Origin"] = "*"
        return response
    except Exception as exc:
        return jsonify(error=str(exc)), 400


@app.get("/api/gold-liquidity/candles")
def gold_liquidity_candles_api():
    if not section_enabled("gold_liquidity"):
        return jsonify(error="Turn on the Gold Liquidity workload to fetch candles."), 409
    try:
        return jsonify(fetch_gold_liquidity_candles(
            str(request.args.get("exchange", "bybit")),
            str(request.args.get("timeframe", "1m")),
            str(request.args.get("start", "")),
            str(request.args.get("end", "")),
        ))
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    except Exception as exc:
        return jsonify(error=str(exc)), 502


@app.get("/api/gold-liquidity/fx")
def gold_liquidity_fx_api():
    if not section_enabled("gold_liquidity"):
        return jsonify(error="Turn on the Gold Liquidity workload to fetch exchange rates."), 409
    try:
        return jsonify(fetch_usd_inr())
    except Exception as exc:
        return jsonify(error=str(exc)), 502


@app.get("/api/gold-liquidity/india-adjustment")
def gold_liquidity_india_adjustment_api():
    if not section_enabled("gold_liquidity"):
        return jsonify(error="Turn on the Gold Liquidity workload to sync the MCX price."), 409
    try:
        return jsonify(fetch_india_market_adjustment())
    except Exception as exc:
        return jsonify(error=str(exc)), 502


@app.get("/api/gold-liquidity/ticker")
def gold_liquidity_ticker_api():
    if not section_enabled("gold_liquidity"):
        return jsonify(error="Turn on the Gold Liquidity workload to fetch live prices."), 409
    try:
        return jsonify(fetch_gold_liquidity_ticker(str(request.args.get("exchange", "bybit"))))
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    except Exception as exc:
        return jsonify(error=str(exc)), 502


@app.get("/api/gold-liquidity/live")
def gold_liquidity_live_api():
    if not section_enabled("gold_liquidity"):
        return jsonify(error="Turn on the Gold Liquidity workload to refresh live data."), 409
    try:
        return jsonify(fetch_gold_liquidity_live(
            str(request.args.get("exchange", "bybit")),
            str(request.args.get("timeframe", "1m")),
        ))
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    except Exception as exc:
        return jsonify(error=str(exc)), 502


def _technical_timeframes_ready(symbol: str) -> list[str]:
    try:
        with sqlite3.connect(TRADES_DB_PATH) as db:
            rows = db.execute("SELECT DISTINCT timeframe FROM technical_levels WHERE symbol=?", (symbol,)).fetchall()
        return sorted({row[0] for row in rows})
    except sqlite3.Error:
        return []


@app.post("/api/chart/analyze")
def chart_analyze_api():
    if not section_enabled("technical"):
        return jsonify(error="Turn on the Technical Analysis workload to analyze charts."), 409
    data = request.get_json(force=True)
    try:
        urls = data.get("urls") or [data.get("url", "")]
        urls = [str(url).strip() for url in urls if str(url).strip()]
        if not urls or len(urls) > 12:
            return jsonify(error="Enter between 1 and 12 Groww option URLs."), 400
        analyses, combined = [], []
        errors = []
        for url in urls:
            try:
                info, points = analyze_groww_chart(url, str(data.get("timeframe", "")).strip() or None)
                contract = f"{info['instrument'].get('index') or info['instrument']['symbol']} {info['instrument'].get('strike') or ''} {info['instrument'].get('option_type') or ''}".strip()
                info["contract_column"] = contract
                analyses.append(info)
                for point in points:
                    point["contract"] = contract
                    combined.append(point)
            except Exception as exc:
                errors.append({"url": url, "error": str(exc)})
        if not analyses:
            return jsonify(error="No contracts could be analyzed.", failures=errors), 400
        table = pivot_minute_prices(analyses, combined)
        first = analyses[0]
        chart_results.update(analysis=first, analyses=analyses, rows=combined, table=table)
        return jsonify(analysis=first, analyses=analyses, rows=combined, table=chart_results["table"], failures=errors)
    except Exception as exc:
        return jsonify(error=str(exc)), 400


@app.get("/api/chart/csv")
def chart_csv():
    if not chart_results["analysis"]: return jsonify(error="Analyze a chart first"), 404
    table = chart_results.get("table") or {"columns": [], "rows": []}
    import csv, io
    output = io.StringIO()
    writer = csv.DictWriter(output, fieldnames=table["columns"])
    writer.writeheader()
    writer.writerows(table["rows"])
    from flask import Response
    return Response(output.getvalue(), mimetype="text/csv", headers={"Content-Disposition":"attachment; filename=minute_prices.csv"})


@app.get("/api/chart/json")
def chart_json():
    if not chart_results["analysis"]: return jsonify(error="Analyze a chart first"), 404
    payload = {"analyses": chart_results["analyses"], "minute_table": chart_results["table"]}
    return app.response_class(json.dumps(payload, indent=2), mimetype="application/json", headers={"Content-Disposition":"attachment; filename=chart_analysis.json"})


@app.get("/api/chart/png")
def chart_image():
    if not chart_results["analysis"]: return jsonify(error="Analyze a chart first"), 404
    from flask import Response
    return Response(chart_png(chart_results["rows"]), mimetype="image/png", headers={"Content-Disposition":"attachment; filename=reconstructed_chart.png"})


@app.get("/api/chart/report")
def chart_report():
    if not chart_results["analysis"]: return jsonify(error="Analyze a chart first"), 404
    info = chart_results["analysis"]
    notes = "\n".join(f"- {warning}" for warning in info.get("warnings", [])) or "- No extraction warnings."
    report = (f"Groww options chart analysis\nURL: {info['input_url']}\nInstrument: {info['instrument'].get('symbol')}\n"
              f"Observed at: {info['observed_at']}\nDisplayed LTP: {info.get('current_displayed_ltp')}\n"
              f"Scale: {info.get('scale_type') or 'uncalibrated'}\nPoints: {info.get('point_count', 0)}\n"
              f"Price status: {'exact' if info.get('prices_exact') else 'estimated or unavailable'}\n"
              f"Calibration: {json.dumps(info.get('calibration'), ensure_ascii=False)}\nWarnings:\n{notes}\n")
    from flask import Response
    return Response(report, mimetype="text/plain", headers={"Content-Disposition":"attachment; filename=analysis_report.txt"})


@app.get("/api/config")
def get_config():
    # Do not expose credential contents; only the configured local path is returned.
    return jsonify(config)


@app.get("/api/workloads")
def get_workloads():
    with lock:
        return jsonify(workloads)


@app.post("/api/workloads")
def update_workloads():
    data = request.get_json(force=True)
    return jsonify(ok=True, **save_workloads(data))


@app.get("/api/trading-settings")
def get_trading_settings():
    with lock:
        return jsonify(trading_settings)


@app.post("/api/trading-settings")
def update_trading_settings():
    data = request.get_json(force=True)
    return jsonify(ok=True, settings=save_trading_settings(data))


def _public_telegram_settings(settings: dict[str, Any]) -> dict[str, Any]:
    return {
        "enabled": bool(settings.get("enabled")),
        "bot_token_configured": bool(settings.get("bot_token")),
        "bot_user_id": str(settings.get("bot_user_id", "")),
        "chat_id": str(settings.get("chat_id", "")),
        "live_scan_chat_id": str(settings.get("live_scan_chat_id", "")),
        "live_scan_updates_enabled": bool(settings.get("live_scan_updates_enabled")),
        "live_scan_interval_seconds": int(settings.get("live_scan_interval_seconds", int(settings.get("live_scan_interval_minutes", 15)) * 60)),
        "live_scan_interval_minutes": int(settings.get("live_scan_interval_minutes", 15)),
    }


@app.get("/api/telegram-settings")
def get_telegram_settings():
    with lock:
        return jsonify(_public_telegram_settings(dict(telegram_settings)))


@app.post("/api/telegram-settings")
def update_telegram_settings():
    global telegram_settings
    incoming = request.get_json(force=True) or {}
    if not isinstance(incoming, dict):
        return jsonify(error="Telegram settings must be an object."), 400
    with lock:
        updated = dict(telegram_settings)
        updated["enabled"] = bool(incoming.get("enabled", updated["enabled"]))
        updated["bot_user_id"] = str(incoming.get("bot_user_id", updated["bot_user_id"])).strip()
        updated["chat_id"] = str(incoming.get("chat_id", updated["chat_id"])).strip()
        updated["live_scan_chat_id"] = str(incoming.get("live_scan_chat_id", updated.get("live_scan_chat_id", ""))).strip()
        updated["live_scan_updates_enabled"] = bool(incoming.get("live_scan_updates_enabled", updated.get("live_scan_updates_enabled", False)))
        allowed_intervals = (3, 5, 10, 15, 30, 45, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400)
        try:
            raw_interval = int(incoming["live_scan_interval_seconds"]) if "live_scan_interval_seconds" in incoming else int(incoming.get("live_scan_interval_minutes", updated.get("live_scan_interval_minutes", 15))) * 60
        except (TypeError, ValueError):
            raw_interval = int(updated.get("live_scan_interval_seconds", 900))
        interval_seconds = min(allowed_intervals, key=lambda value: abs(value - raw_interval))
        updated["live_scan_interval_seconds"] = interval_seconds
        updated["live_scan_interval_minutes"] = max(1, (interval_seconds + 59) // 60)
        if incoming.get("clear_token"):
            updated["bot_token"] = ""
        elif str(incoming.get("bot_token", "")).strip():
            updated["bot_token"] = str(incoming["bot_token"]).strip()
        if updated["enabled"] and not all((updated["bot_token"], updated["bot_user_id"], _parse_telegram_chat_ids(updated["chat_id"]))):
            return jsonify(error="Enter the bot token, bot ID or username, and trade notification chat ID before enabling trade cards."), 400
        live_destinations = updated["live_scan_chat_id"] or updated["chat_id"]
        if updated["live_scan_updates_enabled"] and not all((updated["bot_token"], updated["bot_user_id"], _parse_telegram_chat_ids(live_destinations))):
            return jsonify(error="Enter the bot token, bot ID or username, and live scanning chat ID before enabling status updates."), 400
        try:
            temporary_path = TELEGRAM_SETTINGS_PATH.with_suffix(".tmp")
            temporary_path.write_text(json.dumps(updated, indent=2), encoding="utf-8")
            os.chmod(temporary_path, 0o600)
            temporary_path.replace(TELEGRAM_SETTINGS_PATH)
            os.chmod(TELEGRAM_SETTINGS_PATH, 0o600)
        except OSError:
            return jsonify(error="Could not save Telegram settings in local app data."), 500
        telegram_settings = updated
        return jsonify(ok=True, settings=_public_telegram_settings(dict(telegram_settings)))


def _telegram_tls_context() -> ssl.SSLContext:
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except (ImportError, OSError):
        return ssl.create_default_context()


def _telegram_api_request(token: str, method: str, payload: bytes,
                          content_type: str) -> dict[str, Any]:
    url = f"https://api.telegram.org/bot{token}/{method}"
    req = urllib.request.Request(url, data=payload, method="POST", headers={
        "Content-Type": content_type,
        "User-Agent": "TradeX-Desktop/1.0",
    })
    try:
        with urllib.request.urlopen(req, timeout=15, context=_telegram_tls_context()) as response:
            raw = response.read()
    except urllib.error.HTTPError as exc:
        try:
            detail = json.loads(exc.read().decode("utf-8", "replace")).get("description", "")
        except Exception:
            detail = ""
        raise RuntimeError(f"Telegram rejected the request{': ' + detail if detail else '.'}") from None
    except urllib.error.URLError as exc:
        reason = str(getattr(exc, "reason", "connection failed"))
        raise RuntimeError(f"Could not connect to Telegram: {reason}") from None
    try:
        result = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise RuntimeError("Telegram returned an unreadable response.") from None
    if not result.get("ok"):
        detail = str(result.get("description") or "request failed")
        raise RuntimeError(f"Telegram rejected the request: {detail}")
    return result


def _send_telegram_message(token: str, chat_id: str, message: str) -> dict[str, Any]:
    payload = json.dumps({"chat_id": chat_id, "text": message}).encode("utf-8")
    return _telegram_api_request(token, "sendMessage", payload, "application/json")


def _send_telegram_message_to_chats(token: str, chat_ids: Any, message: str) -> int:
    destinations = _parse_telegram_chat_ids(chat_ids)
    if not destinations:
        raise RuntimeError("No Telegram destination chat IDs are configured.")
    failures: list[str] = []
    sent = 0
    for chat_id in destinations:
        try:
            _send_telegram_message(token, chat_id, message)
            sent += 1
        except Exception as exc:
            failures.append(f"{chat_id}: {exc}")
    if failures:
        raise RuntimeError(f"Telegram delivered to {sent}/{len(destinations)} chats; failed: {'; '.join(failures)}")
    return sent


def _notify_telegram_live_scan() -> None:
    global _last_telegram_live_scan_sent, _telegram_live_scan_started_at
    with lock:
        settings = dict(telegram_settings)
        enabled = scraping_enabled
        scanning = bool(state.get("scanning"))
        stage = str(state.get("scan_stage") or "Updating live market data")
    if not (settings.get("live_scan_updates_enabled") and enabled and scanning):
        return
    token = str(settings.get("bot_token", ""))
    chat_ids = settings.get("live_scan_chat_id") or settings.get("chat_id", "")
    if not token or not _parse_telegram_chat_ids(chat_ids):
        return
    now = time.monotonic()
    interval_seconds = int(settings.get("live_scan_interval_seconds", int(settings.get("live_scan_interval_minutes", 15)) * 60))
    if not _last_telegram_live_scan_sent and now - _telegram_live_scan_started_at < interval_seconds:
        return
    if _last_telegram_live_scan_sent and now - _last_telegram_live_scan_sent < interval_seconds:
        return
    with lock:
        # Reserve this interval before network I/O so overlapping API requests
        # cannot produce duplicate messages.
        if now - _last_telegram_live_scan_sent < interval_seconds:
            return
        _last_telegram_live_scan_sent = now
    try:
        _send_telegram_message_to_chats(token, chat_ids, f"TradeX: live scanning is happening. Current status: {stage}.")
        log_event("Live scanning status sent to Telegram")
    except Exception as exc:
        with lock:
            _last_telegram_live_scan_sent = 0.0
        log_event(f"Telegram live scanning status delivery failed: {exc}", "warning")


def _telegram_get_me(token: str, expected_identity: str) -> dict[str, Any]:
    result = _telegram_api_request(token, "getMe", b"{}", "application/json")
    bot = result.get("result") or {}
    expected = expected_identity.strip().lstrip("@").casefold()
    actual_id = str(bot.get("id", ""))
    username = str(bot.get("username", "")).lstrip("@").casefold()
    if expected and expected not in (actual_id, username):
        raise RuntimeError("The configured bot ID or username does not match this API token.")
    return bot


def _format_telegram_inr(value: Any) -> str:
    try:
        number = float(value or 0)
    except (TypeError, ValueError):
        number = 0.0
    return f"₹{number:,.2f}"


def _render_trade_card(trade: dict[str, Any]) -> bytes:
    from PIL import Image, ImageColor, ImageDraw, ImageFilter, ImageFont

    legs = trade.get("exit_legs") or []
    position = trade.get("position") or {}
    try:
        realized = float(trade.get("realized_pnl") or 0)
    except (TypeError, ValueError):
        realized = 0.0
    positive = realized >= 0
    outcome = "#00E69A" if positive else "#FF3D62"
    outcome_dim = "#09231F" if positive else "#2B111B"
    blue = "#20C8FF"
    blue_dim = "#081A2A"
    width, height = 720, 1600

    # The tall canvas follows the reference composition: brand, portfolio-style
    # result summary, a framed completed trade, then the TradeX footer.
    image = Image.new("RGB", (width, height), "#040A13")
    pixels = image.load()
    for y in range(height):
        fade = y / max(1, height - 1)
        row = (3 + int(3 * fade), 8 + int(6 * fade), 17 + int(12 * fade))
        for x in range(width):
            pixels[x, y] = row
    draw = ImageDraw.Draw(image)
    for offset in range(-height, width, 160):
        draw.polygon([(offset, 0), (offset + 64, 0), (offset + height + 64, height),
                      (offset + height, height)], fill="#071321")
    draw.polygon([(0, 0), (70, 0), (0, 70)], fill="#092B3A")
    draw.polygon([(width, height), (width - 120, height), (width, height - 150)], fill="#091638")
    draw.line([(0, 0), (0, 70), (70, 0)], fill="#16C8F5", width=2)

    font_paths = {
        "regular": [
            "/System/Library/Fonts/HelveticaNeue.ttc",
            "/System/Library/Fonts/Supplemental/Devanagari Sangam MN.ttc",
            "/System/Library/Fonts/Supplemental/Arial.ttf",
            "/System/Library/Fonts/Helvetica.ttc",
            "C:/Windows/Fonts/Nirmala.ttf",
            "C:/Windows/Fonts/arial.ttf",
        ],
        "bold": [
            "/System/Library/Fonts/HelveticaNeue.ttc",
            "/System/Library/Fonts/Supplemental/Devanagari Sangam MN.ttc",
            "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
            "/System/Library/Fonts/Helvetica.ttc",
            "C:/Windows/Fonts/NirmalaB.ttf",
            "C:/Windows/Fonts/arialbd.ttf",
        ],
    }

    def font(size: int, bold: bool = False):
        for font_path in font_paths["bold" if bold else "regular"]:
            try:
                index = 1 if bold and font_path.endswith("HelveticaNeue.ttc") else 0
                return ImageFont.truetype(font_path, size, index=index)
            except OSError:
                continue
        return ImageFont.load_default()

    f_micro = font(13)
    f_small = font(16)
    f_body = font(19)
    f_title = font(27, True)
    f_brand = font(37, True)
    f_hero = font(48, True)
    f_metric = font(23, True)

    def fit_font(text: str, size: int, max_width: int, bold: bool = False, min_size: int = 12):
        chosen = font(size, bold)
        while draw.textlength(text, font=chosen) > max_width and size > min_size:
            size -= 1
            chosen = font(size, bold)
        return chosen

    def glow_round(box: tuple[int, int, int, int], color: str, radius: int = 18,
                   width_px: int = 7, blur: int = 14, alpha: int = 170):
        layer = Image.new("RGBA", (width, height), (0, 0, 0, 0))
        glow_draw = ImageDraw.Draw(layer)
        glow_draw.rounded_rectangle(box, radius=radius,
                                     outline=(*ImageColor.getrgb(color), alpha), width=width_px)
        layer = layer.filter(ImageFilter.GaussianBlur(blur))
        nonlocal image, draw
        image = Image.alpha_composite(image.convert("RGBA"), layer).convert("RGB")
        draw = ImageDraw.Draw(image)

    def fmt(value: Any) -> str:
        return _format_telegram_inr(value)

    # Work out the actual saved cash flows and per-leg values.
    cash_in = 0.0
    cash_out = 0.0
    prepared_legs = []
    fallback_lot_size = position.get("lot_size") or position.get("units") or 1
    for leg in legs:
        try:
            lots = max(1, int(float(leg.get("lots") or 1)))
            entry = float(leg.get("entry_price", leg.get("entry", 0)) or 0)
            exit_price = float(leg.get("exit_price") or 0)
            lot_size = float(leg.get("lotSize") or fallback_lot_size or 1)
        except (TypeError, ValueError):
            lots, entry, exit_price, lot_size = 1, 0.0, 0.0, 1.0
        leg_pnl = float(leg.get("pnl") if leg.get("pnl") is not None else
                        (exit_price - entry) * lots * lot_size)
        units = int(lot_size * lots)
        cash_in += entry * units
        cash_out += exit_price * units
        prepared_legs.append((leg, lots, entry, exit_price, lot_size, units, leg_pnl))
    roi = realized / cash_in * 100 if cash_in else 0.0

    # Brand header and overview chip.
    logo_paths = [
        Path(__file__).resolve().parent / "assets" / "TradeX-Logo-Source.png",
        Path(__file__).resolve().parent.parent / "TradeX-Logo-Source.png",
    ]
    for logo_path in logo_paths:
        try:
            logo = Image.open(logo_path).convert("RGBA")
            bbox = logo.getchannel("A").getbbox()
            if bbox:
                logo = logo.crop(bbox)
            logo.thumbnail((72, 66), Image.Resampling.LANCZOS)
            image_rgba = image.convert("RGBA")
            image_rgba.alpha_composite(logo, (37, 62))
            image = image_rgba.convert("RGB")
            draw = ImageDraw.Draw(image)
            break
        except (OSError, ValueError):
            continue
    draw.text((124, 72), "TRADE", fill="#F5F8FF", font=f_brand)
    draw.text((246, 72), "X", fill=blue, font=f_brand)
    draw.line((125, 119, 288, 119), fill="#16546C", width=2)
    draw.text((126, 126), "TRADE  ·  TRACK  ·  GROW", fill="#9BAFC0", font=f_micro)

    overview_chip = (445, 73, 686, 127)
    glow_round(overview_chip, blue, radius=27, width_px=5, blur=12, alpha=110)
    draw.rounded_rectangle(overview_chip, radius=27, fill="#071521", outline="#1B526B", width=1)
    draw.ellipse((465, 92, 482, 109), fill="#00E69A")
    draw.text((496, 88), "PORTFOLIO OVERVIEW", fill="#D9E6F4", font=f_small)

    # Summary numbers are derived from this completed trade, never guessed from
    # an account balance that is not part of the Telegram payload.
    summary_box = (30, 194, 690, 422)
    glow_round(summary_box, blue, radius=26, width_px=7, blur=20, alpha=115)
    draw.rounded_rectangle(summary_box, radius=25, fill="#07141F", outline="#155069", width=1)
    draw.text((60, 219), "TRADE EXIT VALUE", fill="#AFC2D4", font=f_body)
    summary_amount = fmt(cash_out if prepared_legs else realized)
    hero_font = fit_font(summary_amount, 47, 375, True, 30)
    draw.text((58, 253), summary_amount, fill="#F5F8FF", font=hero_font)

    roi_text = f"{'+' if roi >= 0 else '−'}{abs(roi):.2f}%"
    pnl_text = f"{'+' if realized >= 0 else '−'}{fmt(abs(realized))}"
    if positive:
        draw.polygon([(62, 368), (73, 347), (84, 368)], fill=outcome)
    else:
        draw.polygon([(62, 349), (84, 349), (73, 370)], fill=outcome)
    draw.text((94, 342), roi_text, fill=outcome, font=font(27, True))
    draw.line((211, 346, 211, 377), fill="#3A5063", width=2)
    pnl_small_font = fit_font(pnl_text, 24, 205, True, 16)
    draw.text((230, 348), pnl_text, fill=outcome, font=pnl_small_font)

    # Candle tape and glowing path are ornamental, while the result and prices
    # shown elsewhere on the card come from the saved trade.
    chart_box = (390, 216, 671, 396)
    for gy in (245, 281, 317, 353, 380):
        draw.line((chart_box[0] + 8, gy, chart_box[2] - 8, gy), fill="#142B3A", width=1)
    candles = [
        (408, 310, 367, 330, 318, True), (433, 288, 348, 319, 298, True),
        (458, 299, 371, 302, 340, False), (483, 271, 346, 339, 286, True),
        (508, 283, 365, 289, 323, False), (533, 257, 337, 320, 271, True),
        (558, 268, 356, 275, 325, False), (583, 239, 323, 322, 253, True),
        (608, 248, 343, 256, 297, False), (633, 222, 310, 296, 236, True),
        (658, 210, 288, 239, 224, True),
    ]
    tape_path = []
    for x, high, low, open_y, close_y, bullish in candles:
        if not positive:
            high, low, open_y, close_y = 600 - low, 600 - high, 600 - open_y, 600 - close_y
            bullish = not bullish
        candle_color = "#05C98B" if bullish else "#E84762"
        draw.line((x + 7, high, x + 7, low), fill=candle_color, width=2)
        draw.rounded_rectangle((x, min(open_y, close_y), x + 14, max(open_y, close_y)),
                               radius=2, fill=candle_color)
        tape_path.append((x + 7, close_y))
    tape_glow = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    ImageDraw.Draw(tape_glow).line(tape_path, fill=(*ImageColor.getrgb(outcome), 190),
                                   width=9, joint="curve")
    tape_glow = tape_glow.filter(ImageFilter.GaussianBlur(13))
    image = Image.alpha_composite(image.convert("RGBA"), tape_glow).convert("RGB")
    draw = ImageDraw.Draw(image)
    draw.line(tape_path, fill=outcome, width=4, joint="curve")
    draw.ellipse((tape_path[-1][0] - 4, tape_path[-1][1] - 4,
                  tape_path[-1][0] + 4, tape_path[-1][1] + 4), fill="#E9FFF8")

    # Main chamfered TradeX card with a layered blue neon rim.
    legs_top = 733
    leg_height = 158
    leg_gap = 18
    leg_count = max(1, len(prepared_legs))
    leg_bottom = legs_top + leg_count * leg_height + max(0, leg_count - 1) * leg_gap
    metrics_top = max(legs_top + leg_height + 24, leg_bottom + 24)
    exit_top = metrics_top + 104
    exit_bottom = exit_top + 116
    card_top = 448
    card_bottom = max(1392, exit_bottom + 42)
    frame = [(47, card_top), (673, card_top), (697, card_top + 25),
             (697, card_bottom - 25), (673, card_bottom), (47, card_bottom),
             (23, card_bottom - 25), (23, card_top + 25)]
    frame_closed = frame + [frame[0]]
    frame_glow = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    ImageDraw.Draw(frame_glow).line(frame_closed, fill=(25, 190, 255, 230), width=15, joint="curve")
    frame_glow = frame_glow.filter(ImageFilter.GaussianBlur(24))
    image = Image.alpha_composite(image.convert("RGBA"), frame_glow).convert("RGB")
    draw = ImageDraw.Draw(image)
    draw.polygon(frame, fill="#06121E", outline=blue, width=2)

    inner = [(51, card_top + 8), (669, card_top + 8), (689, card_top + 28),
             (689, card_bottom - 28), (669, card_bottom - 8), (51, card_bottom - 8),
             (31, card_bottom - 28), (31, card_top + 28)]
    mask = Image.new("L", (width, height), 0)
    ImageDraw.Draw(mask).polygon(inner, fill=255)
    facets = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    facet_draw = ImageDraw.Draw(facets)
    facet_draw.polygon([(31, card_top + 28), (140, card_top + 8), (31, card_top + 160)],
                       fill=(10, 169, 207, 35))
    facet_draw.polygon([(689, card_bottom - 28), (565, card_bottom - 8),
                        (689, card_bottom - 188)], fill=(27, 110, 255, 35))
    for offset in range(-height, width, 160):
        facet_draw.line((offset, card_top, offset + card_bottom - card_top,
                         card_bottom), fill=(24, 132, 188, 25), width=34)
    clipped_facets = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    clipped_facets.paste(facets, (0, 0), mask)
    image = Image.alpha_composite(image.convert("RGBA"), clipped_facets).convert("RGB")
    draw = ImageDraw.Draw(image)
    draw.line(frame_closed, fill="#38D7FF", width=2, joint="curve")
    draw.line([(47, card_top), (673, card_top), (697, card_top + 25)],
              fill="#48D9FF", width=3, joint="curve")
    draw.line([(697, card_bottom - 25), (673, card_bottom), (47, card_bottom)],
              fill="#5578FF", width=3, joint="curve")

    # Card identity and completed badge.
    if logo_paths:
        for logo_path in logo_paths:
            try:
                logo = Image.open(logo_path).convert("RGBA")
                bbox = logo.getchannel("A").getbbox()
                if bbox:
                    logo = logo.crop(bbox)
                logo.thumbnail((49, 48), Image.Resampling.LANCZOS)
                image_rgba = image.convert("RGBA")
                image_rgba.alpha_composite(logo, (59, 477))
                image = image_rgba.convert("RGB")
                draw = ImageDraw.Draw(image)
                break
            except (OSError, ValueError):
                continue
    draw.text((119, 480), "TRADE", fill="#F4F8FF", font=font(27, True))
    draw.text((205, 480), "X", fill=blue, font=font(27, True))
    badge = (466, 480, 656, 523)
    glow_round(badge, "#00E69A", radius=23, width_px=5, blur=11, alpha=120)
    draw.rounded_rectangle(badge, radius=22, fill="#09231F", outline="#00E69A", width=1)
    draw.ellipse((481, 493, 498, 510), fill="#00E69A")
    draw.line((486, 501, 491, 506, 494, 496), fill="#03140F", width=2)
    draw.text((507, 493), "TRADE COMPLETED", fill="#EAF6FF", font=f_micro)
    draw.line((59, 543, 660, 543), fill="#294052", width=1)

    symbol = str(position.get("index") or "TRADE").upper()
    strategy = str(position.get("strategy") or "Options position")
    heading = f"{symbol}  ·  {strategy}"
    draw.text((62, 558), heading, fill="#F5F7FA", font=fit_font(heading, 27, 590, True, 17))

    expiry = str(position.get("expiry") or "Expiry unavailable")
    def parse_time(value: Any):
        if not value:
            return None
        try:
            parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
            return parsed.astimezone() if parsed.tzinfo else parsed.astimezone()
        except (TypeError, ValueError, OverflowError):
            return None

    opened_raw = trade.get("opened_at") or position.get("opened_at") or position.get("created_at") or ""
    closed_raw = trade.get("closed_at") or ""
    opened_dt = parse_time(opened_raw)
    closed_dt = parse_time(closed_raw)
    closed_label = closed_dt.strftime("%d %b %Y, %I:%M:%S %p %Z") if closed_dt else str(closed_raw or "—")
    opened_label = opened_dt.strftime("%d %b %Y, %I:%M:%S %p %Z") if opened_dt else str(opened_raw or "—")
    held_label = "—"
    if opened_dt and closed_dt:
        elapsed = max(0, int((closed_dt - opened_dt).total_seconds()))
        days, remainder = divmod(elapsed, 86400)
        hours, remainder = divmod(remainder, 3600)
        minutes, seconds = divmod(remainder, 60)
        held_label = " ".join(value for value in (
            f"{days}d" if days else "", f"{hours}h" if hours else "",
            f"{minutes}m" if minutes else "", f"{seconds}s" if not days else "",
        ) if value) or "0s"
    draw.text((63, 602), f"EXPIRY  {expiry}", fill="#BBCADB", font=f_small)
    draw.text((340, 602), f"CLOSED  {closed_label}", fill="#BBCADB",
              font=fit_font(f"CLOSED  {closed_label}", 15, 316, False, 11))

    info_box = (59, 632, 661, 704)
    draw.rounded_rectangle(info_box, radius=14, fill="#091A29", outline="#193B50", width=1)
    info_columns = [(77, "OPENED", opened_label), (320, "HOLD TIME", held_label)]
    for x, label, value in info_columns:
        draw.text((x, 641), label, fill=blue, font=f_micro)
        draw.text((x, 664), value, fill="#D3DDE8", font=fit_font(value, 15, 315 if x == 77 else 315, False, 11))

    # Each contract gets its own large, outcome-colored panel.
    if not prepared_legs:
        draw.rounded_rectangle((59, legs_top, 661, legs_top + leg_height), radius=18,
                               fill="#091724", outline="#20465A", width=1)
        draw.text((82, legs_top + 65), "No contract leg details were saved for this trade.",
                  fill="#B6C5D2", font=f_body)
    for index, (leg, lots, entry, exit_price, lot_size, units, leg_pnl) in enumerate(prepared_legs):
        y = legs_top + index * (leg_height + leg_gap)
        side = str(leg.get("side") or "").upper()
        strike = str(leg.get("strike") or "—")
        leg_color = "#00E69A" if leg_pnl >= 0 else "#FF3D62"
        leg_fill = "#071B1D" if leg_pnl >= 0 else "#1D111B"
        leg_box = (59, y, 661, y + leg_height)
        draw.rounded_rectangle(leg_box, radius=19, fill=leg_fill, outline=leg_color, width=1)
        glow_round(leg_box, leg_color, radius=20, width_px=7, blur=13, alpha=110)
        draw.rounded_rectangle(leg_box, radius=19, outline="#175343" if leg_pnl >= 0 else "#63283A", width=1)
        draw.rounded_rectangle((59, y + 15, 69, y + leg_height - 15), radius=5, fill=leg_color)
        heading_leg = f"{strike}  {side}"
        draw.text((88, y + 20), heading_leg, fill="#F5F8FC", font=font(25, True))
        pnl_leg_text = f"P&L  {'+' if leg_pnl >= 0 else '−'}{fmt(abs(leg_pnl))}"
        draw.text((661 - draw.textlength(pnl_leg_text, font=font(21, True)) - 18, y + 23),
                  pnl_leg_text, fill=leg_color, font=font(21, True))
        draw.line((88, y + 61, 635, y + 61), fill="#253B49", width=1)
        draw.text((89, y + 75), f"BUY   {fmt(entry)}", fill="#D3DDE8", font=f_body)
        draw.text((310, y + 75), f"SELL   {fmt(exit_price)}", fill="#D3DDE8", font=f_body)
        unit_change = exit_price - entry
        unit_text = f"{'+' if unit_change >= 0 else '−'}{fmt(abs(unit_change))} / unit"
        draw.text((661 - draw.textlength(unit_text, font=f_small) - 20, y + 79),
                  unit_text, fill=leg_color, font=f_small)
        details = (f"{lots} lot{'s' if lots != 1 else ''}  ·  {units:,} units  ·  "
                   f"Buy value {fmt(entry * units)}  ·  Sell value {fmt(exit_price * units)}")
        draw.text((89, y + 119), details, fill="#91A6B7", font=fit_font(details, 13, 535, False, 10))

    metrics_box = (59, metrics_top, 661, metrics_top + 82)
    draw.rounded_rectangle(metrics_box, radius=15, fill="#091A29", outline="#193B50", width=1)
    entry_spot = position.get("entry_spot", position.get("spot"))
    exit_spot = trade.get("exit_spot", position.get("exit_spot"))
    max_profit = position.get("max_profit_achieved")
    max_drawdown = position.get("max_drawdown")
    market_metrics = [
        ("ENTRY SPOT", fmt(entry_spot) if entry_spot is not None else "—", "#D5E1EB"),
        ("EXIT SPOT", fmt(exit_spot) if exit_spot is not None else "—", "#D5E1EB"),
        ("MAX PROFIT", f"+{fmt(abs(float(max_profit)))}" if max_profit is not None else "—", "#00E69A"),
        ("MAX DRAWDOWN", f"−{fmt(abs(float(max_drawdown)))}" if max_drawdown is not None else "—", "#FF3D62"),
    ]
    for index, (label, value, color) in enumerate(market_metrics):
        x = 76 + index * 146
        draw.text((x, metrics_top + 12), label, fill=blue if index < 2 else "#91A6B7", font=font(11))
        draw.text((x, metrics_top + 40), value, fill=color, font=fit_font(value, 16, 135, True, 11))

    exit_box = (59, exit_top + 20, 661, exit_bottom)
    draw.rounded_rectangle(exit_box, radius=15, fill="#091A29", outline="#193B50", width=1)
    draw.ellipse((78, exit_top + 42, 105, exit_top + 69), fill="#102D40", outline=blue, width=1)
    draw.text((88, exit_top + 44), "i", fill="#DDF7FF", font=font(16, True))
    draw.text((119, exit_top + 39), "EXIT DETAILS", fill=blue, font=f_micro)
    exit_reason = str(trade.get("exit_reason") or "Paper trade")
    draw.text((119, exit_top + 61), exit_reason[:68], fill="#D3DDE8",
              font=fit_font(exit_reason, 16, 520, False, 11))
    safe_exit = position.get("safe_exit") if isinstance(position.get("safe_exit"), dict) else {}
    safe_parts = []
    if safe_exit.get("target_min") is not None or safe_exit.get("target_max") is not None:
        safe_parts.append(f"Target {fmt(safe_exit.get('target_min') or 0)}–{fmt(safe_exit.get('target_max') or 0)}")
    if safe_exit.get("stop_loss") is not None:
        safe_parts.append(f"Stop loss {fmt(safe_exit.get('stop_loss'))}")
    safe_line = "  ·  ".join(safe_parts) if safe_parts else f"Invested {fmt(cash_in)}   ·   Returned {fmt(cash_out)}"
    draw.text((119, exit_top + 87), safe_line[:76], fill="#91A6B7",
              font=fit_font(safe_line, 13, 520, False, 10))

    trade_id = str(trade.get("position_id") or position.get("id") or "—")
    draw.text((62, card_bottom - 47), f"TRADE ID  {trade_id}", fill="#7890A2", font=f_micro)
    draw.text((658 - draw.textlength("TRADEX PAPER TRADE", font=f_micro), card_bottom - 47),
              "TRADEX PAPER TRADE", fill=blue, font=f_micro)

    # Matching footer lockup and diagonal neon rails.
    footer_y = 1490
    draw.line((42, footer_y + 12, 214, footer_y + 12), fill="#19D5F5", width=3)
    draw.line((506, footer_y + 12, 678, footer_y + 12), fill="#5A3FFF", width=3)
    draw.line((42, footer_y + 12, 58, footer_y - 2), fill="#19D5F5", width=3)
    draw.line((662, footer_y - 2, 678, footer_y + 12), fill="#5A3FFF", width=3)
    footer_word = "T R A D E X"
    footer_font = font(24, True)
    draw.text(((width - draw.textlength(footer_word, font=footer_font)) / 2, footer_y - 3),
              footer_word, fill="#DCEBFA", font=footer_font)
    tagline = "T R A D E   •   T R A C K   •   G R O W"
    tagline_font = font(14)
    draw.text(((width - draw.textlength(tagline, font=tagline_font)) / 2, footer_y + 41),
              tagline, fill="#A9BAD0", font=tagline_font)

    output = io.BytesIO()
    image.save(output, format="PNG", optimize=True)
    return output.getvalue()

def _send_telegram_photo(token: str, chat_id: str, image_bytes: bytes, caption: str) -> dict[str, Any]:
    boundary = "----TradeX" + uuid.uuid4().hex
    fields = {"chat_id": chat_id, "caption": caption}
    parts = []
    for name, value in fields.items():
        parts.extend([
            f"--{boundary}\r\n".encode(),
            f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode(),
            str(value).encode("utf-8"), b"\r\n",
        ])
    parts.extend([
        f"--{boundary}\r\n".encode(),
        b'Content-Disposition: form-data; name="photo"; filename="tradex-trade.png"\r\n',
        b"Content-Type: image/png\r\n\r\n", image_bytes, b"\r\n",
        f"--{boundary}--\r\n".encode(),
    ])
    payload = b"".join(parts)
    return _telegram_api_request(token, "sendPhoto", payload, f"multipart/form-data; boundary={boundary}")


def _send_telegram_photo_to_chats(token: str, chat_ids: Any, image_bytes: bytes, caption: str) -> int:
    destinations = _parse_telegram_chat_ids(chat_ids)
    if not destinations:
        raise RuntimeError("No Telegram destination chat IDs are configured.")
    failures: list[str] = []
    sent = 0
    for chat_id in destinations:
        try:
            _send_telegram_photo(token, chat_id, image_bytes, caption)
            sent += 1
        except Exception as exc:
            failures.append(f"{chat_id}: {exc}")
    if failures:
        raise RuntimeError(f"Telegram delivered to {sent}/{len(destinations)} chats; failed: {'; '.join(failures)}")
    return sent


def _send_trade_card_to_telegram(trade: dict[str, Any], test_message: bool = False) -> str:
    with lock:
        settings = dict(telegram_settings)
    if not test_message and not settings.get("enabled"):
        return "disabled"
    token = str(settings.get("bot_token", ""))
    bot_identity = str(settings.get("bot_user_id", ""))
    chat_ids = settings.get("chat_id", "")
    if not token or not bot_identity or not _parse_telegram_chat_ids(chat_ids):
        raise RuntimeError("Telegram bot token, bot ID or username, and chat ID are not configured.")
    bot = _telegram_get_me(token, bot_identity)
    pnl = float(trade.get("realized_pnl") or 0)
    symbol = str((trade.get("position") or {}).get("index") or "Trade")
    caption = f"{symbol} trade completed · {'+' if pnl >= 0 else '−'}{_format_telegram_inr(abs(pnl))} realized P&L"
    _send_telegram_photo_to_chats(token, chat_ids, _render_trade_card(trade), caption)
    return str(bot.get("username") or bot.get("id") or "Telegram bot")


def _notify_telegram_trade_completed(trade: dict[str, Any]) -> None:
    try:
        bot_name = _send_trade_card_to_telegram(trade)
        if bot_name != "disabled":
            log_event(f"Completed trade card sent to Telegram via @{bot_name.lstrip('@')}")
    except Exception as exc:
        log_event(f"Telegram trade card delivery failed: {exc}", "warning")


@app.post("/api/telegram/test")
def send_telegram_test_card():
    now = datetime.now().astimezone().isoformat(timespec="seconds")
    sample = {
        "position": {"index": "TradeX Test", "strategy": "Telegram card preview", "expiry": "Preview"},
        "closed_at": now,
        "exit_reason": "Settings test",
        "realized_pnl": 49.0,
        "exit_legs": [{"strike": "129000", "side": "CE", "lots": 1,
                        "entry_price": 100.0, "exit_price": 149.0, "lotSize": 1}],
    }
    try:
        bot_name = _send_trade_card_to_telegram(sample, test_message=True)
    except Exception as exc:
        return jsonify(error=str(exc)), 502
    return jsonify(ok=True, bot=bot_name)


@app.post("/api/telegram/test-live-update")
def send_telegram_live_update_test():
    with lock:
        settings = dict(telegram_settings)
        scraping = bool(scraping_enabled)
        stage = str(state.get("scan_stage") or ("Updating live market data" if scraping else "Scraping is off"))
    token = str(settings.get("bot_token", ""))
    bot_identity = str(settings.get("bot_user_id", ""))
    chat_ids = settings.get("live_scan_chat_id") or settings.get("chat_id", "")
    if not token or not bot_identity or not _parse_telegram_chat_ids(chat_ids):
        return jsonify(error="Enter the bot token, bot username or ID, and destination chat ID first."), 400
    try:
        bot = _telegram_get_me(token, bot_identity)
        interval_seconds = int(settings.get("live_scan_interval_seconds", int(settings.get("live_scan_interval_minutes", 15)) * 60))
        interval = f"{interval_seconds} seconds" if interval_seconds < 60 else f"{interval_seconds // 60} minute(s)"
        sent_at = datetime.now().astimezone().strftime("%d %b %Y %I:%M:%S %p %Z")
        message = (
            "TradeX live update test ✅\n"
            "Telegram delivery is working.\n"
            f"Scraper: {'ON' if scraping else 'OFF'} · {stage}\n"
            f"Periodic update interval: {interval}\n"
            f"Sent: {sent_at}"
        )
        sent_count = _send_telegram_message_to_chats(token, chat_ids, message)
    except Exception as exc:
        return jsonify(error=str(exc)), 502
    return jsonify(ok=True, bot=str(bot.get("username") or bot.get("id") or "Telegram bot"), sent_to=sent_count)


@app.get("/api/midpoint-alerts")
def get_midpoint_alert_settings():
    with lock:
        return jsonify(midpoint_alerts)


@app.post("/api/midpoint-alerts")
def update_midpoint_alert_settings():
    data = request.get_json(force=True)
    return jsonify(ok=True, **save_midpoint_alerts(data))


@app.post("/api/config")
def update_config():
    data = request.get_json(force=True)
    data["refresh_seconds"] = min(60.0, max(0.1, float(data.get("refresh_seconds", 0.5))))
    for index in data.get("indices", []):
        if not valid_url(index.get("url", "")):
            return jsonify(error=f"Invalid URL for {index.get('name', 'index')}") , 400
    save_config(data)
    return jsonify(ok=True)


LAST_SNAPSHOT_PATH = DATA_DIR / "tradex_last_snapshot.json"
TRADES_DB_PATH = DATA_DIR / "tradex_trades.sqlite3"


def init_trades_db() -> None:
    global wallet_settings
    with sqlite3.connect(TRADES_DB_PATH) as db:
        db.execute("""CREATE TABLE IF NOT EXISTS closed_trades (
            position_id TEXT PRIMARY KEY,
            closed_at TEXT NOT NULL,
            symbol TEXT NOT NULL,
            strategy TEXT NOT NULL DEFAULT '',
            expiry TEXT NOT NULL DEFAULT '',
            realized_pnl REAL NOT NULL,
            trade_json TEXT NOT NULL
        )""")
        columns = {row[1] for row in db.execute("PRAGMA table_info(closed_trades)").fetchall()}
        if "balance_applied" not in columns:
            db.execute("ALTER TABLE closed_trades ADD COLUMN balance_applied INTEGER NOT NULL DEFAULT 0")
        db.execute("""CREATE TABLE IF NOT EXISTS paper_account (
            account_id INTEGER PRIMARY KEY CHECK (account_id = 1),
            balance REAL NOT NULL DEFAULT 100000
        )""")
        db.execute("""CREATE TABLE IF NOT EXISTS wallet_open_positions (
            position_id TEXT PRIMARY KEY,
            market TEXT NOT NULL,
            invested REAL NOT NULL CHECK (invested >= 0),
            position_json TEXT NOT NULL DEFAULT '{}'
        )""")
        open_position_columns = {row[1] for row in db.execute("PRAGMA table_info(wallet_open_positions)").fetchall()}
        if "position_json" not in open_position_columns:
            db.execute("ALTER TABLE wallet_open_positions ADD COLUMN position_json TEXT NOT NULL DEFAULT '{}'")
        db.execute("INSERT OR IGNORE INTO paper_account (account_id, balance) VALUES (1, 100000)")
        if wallet_settings.get("main_balance") is not None:
            db.execute("UPDATE paper_account SET balance = ? WHERE account_id = 1", (wallet_settings["main_balance"],))
        pending = db.execute(
            "SELECT position_id, symbol, realized_pnl FROM closed_trades WHERE balance_applied = 0"
        ).fetchall()
        if pending:
            pending_pnl = sum(float(row[2] or 0) for row in pending)
            balance_row = db.execute("SELECT balance FROM paper_account WHERE account_id = 1").fetchone()
            main_balance = max(0.0, float(balance_row[0] if balance_row else 100000.0) + pending_pnl)
            markets = {name: dict(value) for name, value in wallet_settings["markets"].items()}
            market_pnl: dict[str, float] = {}
            for _, symbol, pnl in pending:
                market_name = str(symbol or "").upper()
                market_pnl[market_name] = market_pnl.get(market_name, 0.0) + float(pnl or 0)
            for market_name, pnl in market_pnl.items():
                if market_name in markets:
                    current_cash = float(markets[market_name].get("wallet_balance", 0) or 0)
                    markets[market_name]["wallet_balance"] = max(0.0, current_cash + pnl)
            wallet_settings = _normalize_wallet_settings({**wallet_settings, "main_balance": main_balance, "markets": markets})
            db.execute("UPDATE paper_account SET balance = ? WHERE account_id = 1", (main_balance,))
            db.executemany("UPDATE closed_trades SET balance_applied = 1 WHERE position_id = ?",
                           [(row[0],) for row in pending])
            temporary_path = WALLET_SETTINGS_PATH.with_suffix(".tmp")
            temporary_path.write_text(json.dumps({**wallet_settings, "main_balance": main_balance}, indent=2), encoding="utf-8")
            os.replace(temporary_path, WALLET_SETTINGS_PATH)


init_trades_db()


def _persist_wallet_settings(settings: dict[str, Any], reserved_total: Optional[float] = None) -> None:
    if reserved_total is None:
        try:
            with sqlite3.connect(TRADES_DB_PATH, timeout=2) as db:
                reserved_total = float(db.execute(
                    "SELECT COALESCE(SUM(invested), 0) FROM wallet_open_positions"
                ).fetchone()[0])
        except sqlite3.Error:
            reserved_total = float(settings.get("wallet_reserved_total", 0) or 0)
    saved_settings = {**settings, "wallet_reserved_total": float(reserved_total or 0)}
    temporary_path = WALLET_SETTINGS_PATH.with_suffix(".tmp")
    temporary_path.write_text(json.dumps(saved_settings, indent=2), encoding="utf-8")
    os.replace(temporary_path, WALLET_SETTINGS_PATH)


def _wallet_settings_with_main_balance() -> dict[str, Any]:
    with sqlite3.connect(TRADES_DB_PATH) as db:
        row = db.execute("SELECT balance FROM paper_account WHERE account_id = 1").fetchone()
        reserved_rows = db.execute(
            "SELECT market, SUM(invested) FROM wallet_open_positions GROUP BY market"
        ).fetchall()
    result = {**wallet_settings, "main_balance": float(row[0]) if row else 100000.0}
    result["markets"] = {name: dict(settings) for name, settings in wallet_settings["markets"].items()}
    reserved_by_market = {str(name): float(amount or 0) for name, amount in reserved_rows}
    result["wallet_reserved_by_market"] = reserved_by_market
    result["wallet_reserved_total"] = sum(reserved_by_market.values())
    allocated_total = 0.0
    for name, market in result["markets"].items():
        market["reserved_capital"] = reserved_by_market.get(name, 0.0)
        allocated_total += float(market.get("wallet_balance", 0) or 0)
    result["main_available_balance"] = max(
        0.0, result["main_balance"] - allocated_total - result["wallet_reserved_total"]
    )
    rows = state.get("rows", []) if not state.get("is_cached") else []
    for name, market in result["markets"].items():
        market_rows = [item for item in rows if str(item.get("index", "")).upper() == name and item.get("expiry")]
        expiries = sorted({str(item.get("expiry")) for item in market_rows})
        if not expiries:
            market["required_cap"] = None
            continue
        expiry_rows = [item for item in market_rows if str(item.get("expiry")) == expiries[0]]
        strikes = sorted({float(item.get("strike")) for item in expiry_rows
                          if _wallet_number(item.get("strike")) and float(item.get("strike")) > 0})
        strike_steps: dict[float, int] = {}
        for previous, current in zip(strikes, strikes[1:]):
            step = round((current - previous) * 100) / 100
            if step > 0:
                strike_steps[step] = strike_steps.get(step, 0) + 1
        strike_step = max(strike_steps, key=lambda step: (strike_steps[step], -step)) if strike_steps else 50.0
        market["strike_step"] = strike_step
        quote = state.get("underlying_prices", {}).get(name, 0)
        if isinstance(quote, dict):
            quote = quote.get("price", quote.get("ltp", quote.get("value", 0)))
        spot = _wallet_number(quote)
        if not strikes or not spot or spot <= 0:
            market["required_cap"] = None
            continue
        center = min(strikes, key=lambda strike: (abs(strike - spot), strike))
        by_strike = {float(item["strike"]): item for item in expiry_rows if _wallet_number(item.get("strike"))}
        lot_size = next((int(item.get("lot_size") or 0) for item in config.get("indices", [])
                         if str(item.get("name", "")).upper() == name), 0)
        strategy_offsets = {"alpha": (0, 0), "beta": (-strike_step, -strike_step), "gamma": (0, -strike_step)}
        requirements = {}
        for strategy, offsets in strategy_offsets.items():
            ce = min(strikes, key=lambda strike: (abs(strike - (center + offsets[0])), strike))
            pe = min(strikes, key=lambda strike: (abs(strike - (center + offsets[1])), strike))
            call = _wallet_number(by_strike.get(ce, {}).get("call"))
            put = _wallet_number(by_strike.get(pe, {}).get("put"))
            if call is not None and put is not None and call > 0 and put > 0 and lot_size > 0:
                requirements[strategy] = (call + put) * lot_size
        market["strategy_requirements"] = requirements
        # The dashboard can recommend a nearby pair whose quoted premium is
        # slightly above the selected ATM offset pair. Keep modest headroom for
        # that difference and for live quote movement; order creation still
        # checks the shared available balance before opening a paper position.
        selected_strategies = market.get("strategies_enabled", [])
        selected_requirements = [requirements[strategy] for strategy in selected_strategies if strategy in requirements]
        market["required_cap"] = max(selected_requirements) * 1.10 if selected_requirements else None
    return result


@app.get("/api/wallet-settings")
def get_wallet_settings():
    with lock:
        return jsonify(_wallet_settings_with_main_balance())


@app.post("/api/wallet-settings")
def update_wallet_settings():
    global wallet_settings
    incoming = request.get_json(force=True)
    try:
        main_balance = float(incoming.get("main_balance"))
    except (TypeError, ValueError):
        return jsonify(error="Enter a valid main paper-wallet balance."), 400
    if not math.isfinite(main_balance) or main_balance < 0 or main_balance > 1_000_000_000_000_000:
        return jsonify(error="Main balance must be between ₹0 and ₹1,000,000,000,000,000."), 400
    normalized = _normalize_wallet_settings({**incoming, "main_balance": main_balance})
    try:
        with lock:
            with sqlite3.connect(TRADES_DB_PATH) as db:
                reserved_total = float(db.execute(
                    "SELECT COALESCE(SUM(invested), 0) FROM wallet_open_positions"
                ).fetchone()[0])
            total_allocated = sum(float(market.get("wallet_balance", 0) or 0)
                                  for market in normalized["markets"].values())
            if total_allocated + reserved_total > main_balance + 0.005:
                return jsonify(error="Market wallet balances and open trade capital cannot exceed the main paper-wallet balance."), 400
            wallet_settings = normalized
            _persist_wallet_settings(wallet_settings)
            with sqlite3.connect(TRADES_DB_PATH) as db:
                db.execute("UPDATE paper_account SET balance = ? WHERE account_id = 1", (main_balance,))
        if any(item.get("enabled") for item in normalized["markets"].values()):
            next_workloads = {group: dict(values) for group, values in workloads.items()}
            next_workloads["sections"]["terminal"] = True
            for name, market in normalized["markets"].items():
                if market.get("enabled"):
                    next_workloads["instruments"][name] = True
            save_workloads(next_workloads)
    except OSError as exc:
        return jsonify(error=f"Could not save wallet settings: {exc}"), 500
    return jsonify(ok=True, settings=_wallet_settings_with_main_balance(), workloads=workloads)


@app.post("/api/wallet-transfer")
def transfer_wallet_funds():
    """Move paper funds atomically between the main and market wallets."""
    global wallet_settings
    payload = request.get_json(silent=True) or {}
    source = str(payload.get("source", "")).strip().upper()
    target = str(payload.get("target", "")).strip().upper()
    try:
        amount = float(payload.get("amount"))
    except (TypeError, ValueError):
        return jsonify(error="Enter a valid transfer amount."), 400
    allowed_wallets = {"MAIN", *WALLET_MARKET_NAMES}
    if source not in allowed_wallets or target not in allowed_wallets:
        return jsonify(error="Choose a valid source and destination wallet."), 400
    if source == target:
        return jsonify(error="Choose two different wallets."), 400
    if not math.isfinite(amount) or amount <= 0 or amount > 1_000_000_000_000_000:
        return jsonify(error="Transfer amount must be greater than ₹0."), 400

    try:
        with lock:
            with sqlite3.connect(TRADES_DB_PATH) as db:
                row = db.execute("SELECT balance FROM paper_account WHERE account_id = 1").fetchone()
            main_balance = float(row[0]) if row else 100000.0
            current = _normalize_wallet_settings(wallet_settings)
            markets = {name: dict(value) for name, value in current["markets"].items()}
            allocated = sum(float(market.get("wallet_balance", 0) or 0) for market in markets.values())
            with sqlite3.connect(TRADES_DB_PATH) as db:
                reserved = float(db.execute(
                    "SELECT COALESCE(SUM(invested), 0) FROM wallet_open_positions"
                ).fetchone()[0])
            main_available = max(0.0, main_balance - allocated - reserved)
            source_balance = main_available if source == "MAIN" else float(
                markets[source].get("wallet_balance", 0) or 0
            )
            if amount > source_balance + 0.005:
                source_label = "unallocated main-wallet balance" if source == "MAIN" else f"{source} wallet balance"
                return jsonify(error=f"Transfer exceeds the {source_label} of ₹{source_balance:,.2f}.",
                               source_balance=source_balance), 400

            if source != "MAIN":
                markets[source]["wallet_balance"] = max(0.0, source_balance - amount)
            if target != "MAIN":
                target_balance = float(markets[target].get("wallet_balance", 0) or 0)
                markets[target]["wallet_balance"] = target_balance + amount

            updated = _normalize_wallet_settings({
                **current,
                "main_balance": main_balance,
                "markets": markets,
            })
            new_allocated = sum(float(market.get("wallet_balance", 0) or 0)
                                for market in updated["markets"].values())
            if new_allocated + reserved > main_balance + 0.005:
                return jsonify(error="Market wallet balances and open trade capital cannot exceed the total paper balance."), 400
            _persist_wallet_settings(updated)
            wallet_settings = updated
    except OSError as exc:
        return jsonify(error=f"Could not save wallet transfer: {exc}"), 500
    except (sqlite3.Error, TypeError, ValueError) as exc:
        return jsonify(error=f"Could not apply wallet transfer: {exc}"), 500

    # Return the canonical snapshot, including reserved open-trade capital.
    # The native app uses this to refresh its Main available amount and every
    # market wallet from the same state the website reads.
    synced_settings = _wallet_settings_with_main_balance()
    new_main_available = float(synced_settings.get("main_available_balance", 0) or 0)
    log_event(f"Paper funds transferred: {source} → {target}, ₹{amount:,.2f}.")
    return jsonify(ok=True, transfer={"source": source, "target": target, "amount": amount},
                   main_available_balance=new_main_available, settings=synced_settings)


def _paper_position_investment(position: dict[str, Any]) -> float:
    try:
        lot_size = float(position.get("lot_size") or position.get("units") or 1)
    except (TypeError, ValueError):
        lot_size = 0
    if not math.isfinite(lot_size) or lot_size <= 0:
        raise ValueError("Trade has an invalid lot size.")
    legs = position.get("legs") if isinstance(position.get("legs"), list) else []
    if not legs:
        legs = []
        for side, strike_key, entry_key, lots_key in (
            ("CE", "callStrike", "callEntry", "callLots"),
            ("PE", "putStrike", "putEntry", "putLots"),
        ):
            if position.get(strike_key):
                legs.append({"type": side, "strike": position.get(strike_key),
                             "entryPrice": position.get(entry_key), "lots": position.get(lots_key)})
    if not legs:
        raise ValueError("Trade must contain at least one option leg.")
    invested = 0.0
    for leg in legs:
        try:
            entry = float(leg.get("entryPrice", leg.get("entry_price", leg.get("entry", 0))))
            lots = float(leg.get("lots", 0))
        except (TypeError, ValueError):
            raise ValueError("Trade has an invalid entry price or lot count.")
        if not math.isfinite(entry) or entry <= 0 or not math.isfinite(lots) or lots <= 0:
            raise ValueError("Trade has an invalid entry price or lot count.")
        invested += entry * lots * lot_size
    if not math.isfinite(invested) or invested <= 0:
        raise ValueError("Trade investment must be greater than ₹0.")
    return invested


@app.post("/api/trades/open")
def reserve_open_paper_trade():
    """Reserve entry capital in its market wallet; retries are idempotent."""
    global wallet_settings
    payload = request.get_json(silent=True) or {}
    position = payload.get("position")
    if not isinstance(position, dict):
        return jsonify(error="An open paper-trade position is required."), 400
    position_id = str(position.get("id", "")).strip()
    market_name = str(position.get("index", "")).strip().upper()
    if not position_id or market_name not in WALLET_MARKET_NAMES:
        return jsonify(error="The position id or market is invalid."), 400
    try:
        invested = _paper_position_investment(position)
    except ValueError as exc:
        return jsonify(error=str(exc)), 400

    try:
        with lock, sqlite3.connect(TRADES_DB_PATH) as db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("SELECT 1 FROM closed_trades WHERE position_id = ?", (position_id,)).fetchone():
                db.rollback()
                return jsonify(error="This position has already been closed."), 409
            existing = db.execute(
                "SELECT market, invested FROM wallet_open_positions WHERE position_id = ?", (position_id,)
            ).fetchone()
            current = _normalize_wallet_settings(wallet_settings)
            markets = {name: dict(value) for name, value in current["markets"].items()}
            market = markets[market_name]
            wallet_cash = float(market.get("wallet_balance", 0) or 0)
            previous_invested = 0.0
            if existing:
                if str(existing[0]) != market_name:
                    db.rollback()
                    return jsonify(error="An open position cannot be moved between market wallets."), 409
                previous_invested = float(existing[1])
            additional_capital = invested - previous_invested
            if additional_capital > wallet_cash + 0.005:
                db.rollback()
                return jsonify(error=f"Insufficient {market_name} wallet funds. Available ₹{wallet_cash:,.2f}; required ₹{invested:,.2f}.",
                               available_balance=wallet_cash, required_capital=invested), 400
            market["wallet_balance"] = max(0.0, wallet_cash - additional_capital)
            updated = _normalize_wallet_settings({**current, "markets": markets})
            if existing:
                db.execute("UPDATE wallet_open_positions SET invested = ?, position_json = ? WHERE position_id = ?",
                           (invested, json.dumps(position, ensure_ascii=False), position_id))
            else:
                db.execute("INSERT INTO wallet_open_positions (position_id, market, invested, position_json) VALUES (?, ?, ?, ?)",
                           (position_id, market_name, invested, json.dumps(position, ensure_ascii=False)))
            wallet_settings = updated
            persisted = {**updated, "main_balance": current.get("main_balance")}
            reserved_total = float(db.execute("SELECT COALESCE(SUM(invested), 0) FROM wallet_open_positions").fetchone()[0])
            _persist_wallet_settings(persisted, reserved_total)
            db.commit()
    except (OSError, sqlite3.Error, TypeError, ValueError) as exc:
        return jsonify(error=f"Could not reserve trade funds: {exc}"), 500

    return jsonify(ok=True, duplicate=bool(existing), invested=invested,
                   wallet_settings=_wallet_settings_with_main_balance())


@app.get("/api/trades/open")
def get_open_paper_trades():
    with sqlite3.connect(TRADES_DB_PATH) as db:
        rows = db.execute(
            "SELECT position_json FROM wallet_open_positions ORDER BY rowid"
        ).fetchall()
    positions = []
    for (raw_position,) in rows:
        try:
            position = json.loads(raw_position)
            if isinstance(position, dict) and position.get("id") is not None:
                positions.append(position)
        except (TypeError, ValueError):
            continue
    return jsonify(positions)


@app.delete("/api/trades/open/<position_id>")
def release_open_paper_trade(position_id: str):
    """Release reserved entry funds when a position card is removed without exit."""
    global wallet_settings
    try:
        with lock, sqlite3.connect(TRADES_DB_PATH) as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT market, invested FROM wallet_open_positions WHERE position_id = ?", (position_id,)
            ).fetchone()
            if not row:
                db.rollback()
                return jsonify(ok=True, already_released=True,
                               wallet_settings=_wallet_settings_with_main_balance())
            market_name, invested = str(row[0]), float(row[1])
            current = _normalize_wallet_settings(wallet_settings)
            markets = {name: dict(value) for name, value in current["markets"].items()}
            markets[market_name]["wallet_balance"] = float(markets[market_name].get("wallet_balance", 0) or 0) + invested
            updated = _normalize_wallet_settings({**current, "markets": markets})
            db.execute("DELETE FROM wallet_open_positions WHERE position_id = ?", (position_id,))
            wallet_settings = updated
            reserved_total = float(db.execute("SELECT COALESCE(SUM(invested), 0) FROM wallet_open_positions").fetchone()[0])
            _persist_wallet_settings({**updated, "main_balance": current.get("main_balance")}, reserved_total)
            db.commit()
    except (OSError, sqlite3.Error, TypeError, ValueError) as exc:
        return jsonify(error=f"Could not release reserved trade funds: {exc}"), 500
    return jsonify(ok=True, wallet_settings=_wallet_settings_with_main_balance())


@app.delete("/api/trades/open")
def release_all_open_paper_trades():
    """Release each open position's reserved funds when resetting the paper ledger."""
    global wallet_settings
    try:
        with lock, sqlite3.connect(TRADES_DB_PATH) as db:
            db.execute("BEGIN IMMEDIATE")
            rows = db.execute(
                "SELECT market, SUM(invested) FROM wallet_open_positions GROUP BY market"
            ).fetchall()
            current = _normalize_wallet_settings(wallet_settings)
            markets = {name: dict(value) for name, value in current["markets"].items()}
            for market_name, invested in rows:
                if market_name in markets:
                    markets[market_name]["wallet_balance"] = float(
                        markets[market_name].get("wallet_balance", 0) or 0
                    ) + float(invested or 0)
            updated = _normalize_wallet_settings({**current, "markets": markets})
            db.execute("DELETE FROM wallet_open_positions")
            wallet_settings = updated
            _persist_wallet_settings({**updated, "main_balance": current.get("main_balance")}, 0.0)
            db.commit()
    except (OSError, sqlite3.Error, TypeError, ValueError) as exc:
        return jsonify(error=f"Could not reset open paper trades: {exc}"), 500
    return jsonify(ok=True, wallet_settings=_wallet_settings_with_main_balance())


@app.get("/api/paper-account")
def get_paper_account():
    with sqlite3.connect(TRADES_DB_PATH) as db:
        row = db.execute("SELECT balance FROM paper_account WHERE account_id = 1").fetchone()
    return jsonify(balance=float(row[0]) if row else 100000.0)


@app.post("/api/paper-account")
def save_paper_account():
    global wallet_settings
    payload = request.get_json() or {}
    try:
        balance = float(payload.get("balance"))
    except (TypeError, ValueError):
        return jsonify(error="Enter a valid paper-trading balance."), 400
    if not math.isfinite(balance) or balance < 0 or balance > 1_000_000_000_000_000:
        return jsonify(error="Balance must be between ₹0 and ₹1,000,000,000,000,000."), 400
    with lock:
        normalized = _normalize_wallet_settings(wallet_settings)
        allocated = sum(float(market.get("wallet_balance", 0) or 0)
                        for market in normalized["markets"].values())
        with sqlite3.connect(TRADES_DB_PATH) as db:
            reserved = float(db.execute(
                "SELECT COALESCE(SUM(invested), 0) FROM wallet_open_positions"
            ).fetchone()[0])
            if allocated + reserved > balance + 0.005:
                return jsonify(error="New balance cannot be lower than market funds plus capital reserved in open trades."), 400
            db.execute("UPDATE paper_account SET balance = ? WHERE account_id = 1", (balance,))
        wallet_settings = {**normalized, "main_balance": balance}
        try:
            _persist_wallet_settings(wallet_settings)
        except OSError as exc:
            return jsonify(error=f"Could not save main balance: {exc}"), 500
    return jsonify(ok=True, balance=balance, wallet_settings=_wallet_settings_with_main_balance())


@app.get("/api/trades/closed")
def get_closed_trades():
    with sqlite3.connect(TRADES_DB_PATH) as db:
        rows = db.execute(
            "SELECT trade_json FROM closed_trades ORDER BY closed_at DESC"
        ).fetchall()
    return jsonify([json.loads(row[0]) for row in rows])


@app.delete("/api/trades/closed/<position_id>")
def delete_closed_trade(position_id: str):
    with sqlite3.connect(TRADES_DB_PATH) as db:
        cursor = db.execute("DELETE FROM closed_trades WHERE position_id = ?", (position_id,))
    if cursor.rowcount == 0:
        return jsonify(error="Trade not found."), 404
    return jsonify(ok=True)


@app.delete("/api/trades/closed")
def clear_closed_trades():
    global wallet_settings
    try:
        with lock, sqlite3.connect(TRADES_DB_PATH) as db:
            db.execute("BEGIN IMMEDIATE")
            rows = db.execute(
                "SELECT market, SUM(invested) FROM wallet_open_positions GROUP BY market"
            ).fetchall()
            current = _normalize_wallet_settings(wallet_settings)
            markets = {name: dict(value) for name, value in current["markets"].items()}
            for market_name, invested in rows:
                if market_name in markets:
                    markets[market_name]["wallet_balance"] = float(
                        markets[market_name].get("wallet_balance", 0) or 0
                    ) + float(invested or 0)
            updated = _normalize_wallet_settings({**current, "markets": markets})
            db.execute("DELETE FROM wallet_open_positions")
            cursor = db.execute("DELETE FROM closed_trades")
            wallet_settings = updated
            _persist_wallet_settings({**updated, "main_balance": current.get("main_balance")}, 0.0)
            db.commit()
            deleted = cursor.rowcount
    except (OSError, sqlite3.Error, TypeError, ValueError) as exc:
        return jsonify(error=f"Could not reset local paper trades: {exc}"), 500
    return jsonify(ok=True, deleted=deleted, wallet_settings=_wallet_settings_with_main_balance())


@app.post("/api/trades/closed")
def save_closed_trade():
    global wallet_settings
    trade = request.get_json() or {}
    position_id = str(trade.get("position_id", "")).strip()
    if not position_id or not isinstance(trade.get("position"), dict):
        return jsonify(error="A position id and position snapshot are required."), 400
    try:
        realized_pnl = float(trade.get("realized_pnl"))
    except (TypeError, ValueError):
        return jsonify(error="A valid realized P&L value is required."), 400

    trade["closed_at"] = datetime.now().astimezone().isoformat(timespec="seconds")
    trade["position_id"] = position_id
    trade["realized_pnl"] = realized_pnl
    position = trade["position"]
    market_name = str(position.get("index", "")).strip().upper()
    try:
        with lock, sqlite3.connect(TRADES_DB_PATH) as db:
            db.execute("BEGIN IMMEDIATE")
            existing_close = db.execute(
                "SELECT trade_json FROM closed_trades WHERE position_id = ?", (position_id,)
            ).fetchone()
            if existing_close:
                db.rollback()
                return jsonify(ok=True, trade=json.loads(existing_close[0]), already_closed=True)

            reservation = db.execute(
                "SELECT market, invested FROM wallet_open_positions WHERE position_id = ?", (position_id,)
            ).fetchone()
            current = _normalize_wallet_settings(wallet_settings)
            markets = {name: dict(value) for name, value in current["markets"].items()}
            main_row = db.execute("SELECT balance FROM paper_account WHERE account_id = 1").fetchone()
            main_balance = float(main_row[0]) if main_row else 100000.0
            if market_name in markets:
                market_cash = float(markets[market_name].get("wallet_balance", 0) or 0)
                if reservation:
                    reserved_market, invested = str(reservation[0]), float(reservation[1])
                    if reserved_market != market_name:
                        db.rollback()
                        return jsonify(error="The open trade reservation does not match this market."), 409
                    fallback_lot_size = float(position.get("lot_size") or position.get("units") or 1)
                    returned = sum(
                        (float(leg.get("exit_price", 0) or 0)
                         * float(leg.get("lots", 0) or 0)
                         * float(leg.get("lotSize") or fallback_lot_size))
                        for leg in (trade.get("exit_legs") or [])
                    )
                    if returned <= 0:
                        returned = invested + realized_pnl
                    markets[market_name]["wallet_balance"] = max(0.0, market_cash + returned)
                    db.execute("DELETE FROM wallet_open_positions WHERE position_id = ?", (position_id,))
                else:
                    # Older saved positions predate server-side reservations.
                    # Apply their net P&L once while retaining the prior
                    # allocation model for their already-funded entry amount.
                    markets[market_name]["wallet_balance"] = max(0.0, market_cash + realized_pnl)

            main_balance = max(0.0, main_balance + realized_pnl)
            db.execute("UPDATE paper_account SET balance = ? WHERE account_id = 1", (main_balance,))
            db.execute("""INSERT INTO closed_trades
                (position_id, closed_at, symbol, strategy, expiry, realized_pnl, trade_json, balance_applied)
                VALUES (?, ?, ?, ?, ?, ?, ?, 1)""",
                (position_id, trade["closed_at"], str(position.get("index", "")),
                 str(position.get("strategy", "")), str(position.get("expiry", "")),
                 realized_pnl, json.dumps(trade, ensure_ascii=False)))
            wallet_settings = _normalize_wallet_settings({**current, "main_balance": main_balance, "markets": markets})
            reserved_total = float(db.execute("SELECT COALESCE(SUM(invested), 0) FROM wallet_open_positions").fetchone()[0])
            _persist_wallet_settings(wallet_settings, reserved_total)
            db.commit()
    except (OSError, sqlite3.Error, TypeError, ValueError) as exc:
        return jsonify(error=f"Could not close paper trade and sync wallet balances: {exc}"), 500
    with lock:
        telegram_enabled = bool(telegram_settings.get("enabled"))
    if telegram_enabled:
        threading.Thread(
            target=_notify_telegram_trade_completed,
            args=(dict(trade),),
            name="telegram-trade-card",
            daemon=True,
        ).start()
    return jsonify(ok=True, trade=trade, wallet_settings=_wallet_settings_with_main_balance())


def save_last_snapshot(rows: list[dict[str, Any]], underlying_prices: dict[str, Any], timestamp: str,
                       option_chain_rows: Optional[list[dict[str, Any]]] = None) -> None:
    if len(rows) < 5 and len(option_chain_rows or []) < 5:
        return
    try:
        LAST_SNAPSHOT_PATH.write_text(json.dumps({
            "rows": rows,
            "option_chain_rows": option_chain_rows or rows,
            "option_chain_complete": bool(state.get("option_chain_complete", False)),
            "full_chain_expiries": state.get("full_chain_expiries", {}),
            "underlying_prices": underlying_prices,
            "underlying_details": state.get("underlying_details", {}),
            "last_update": timestamp
        }, indent=2), encoding="utf-8")
    except Exception:
        pass


def load_last_snapshot() -> Optional[dict[str, Any]]:
    if LAST_SNAPSHOT_PATH.is_file():
        try:
            return json.loads(LAST_SNAPSHOT_PATH.read_text(encoding="utf-8"))
        except Exception:
            pass
    return None


@app.get("/api/state")
def get_state():
    _notify_telegram_live_scan()
    result = {**state}
    enabled_names = {str(item.get("name", "")).strip().upper() for item in active_market_indices()}
    if enabled_names:
        result["rows"] = [row for row in result.get("rows", [])
                          if str(row.get("index", "")).strip().upper() in enabled_names]
        result["underlying_prices"] = {key: value for key, value in result.get("underlying_prices", {}).items()
                                       if str(key).strip().upper() in enabled_names}
        result["underlying_details"] = {key: value for key, value in result.get("underlying_details", {}).items()
                                        if str(key).strip().upper() in enabled_names}
    else:
        result["rows"] = []
        result["underlying_prices"] = {}
        result["underlying_details"] = {}
    result["workloads"] = workloads
    with lock:
        result["trading_settings"] = dict(trading_settings)
        result["midpoint_alerts"] = dict(midpoint_alerts)
        result["wallet_settings"] = _wallet_settings_with_main_balance()
    result["refresh_seconds"] = float(config.get("refresh_seconds", 2.0))
    result["live_strikes_each_side"] = int(trading_settings.get("live_strikes_each_side", 3))
    # Full chains are fetched on demand by each Portfolio PnL card. Keep the
    # fast dashboard polling payload compact.
    result.pop("option_chain_rows", None)
    result["market_lot_sizes"] = {
        str(item.get("name", "")): int(item.get("lot_size") or 0)
        for item in config.get("indices", [])
        if item.get("name") and item.get("lot_size")
    }
    with lock:
        result["enabled"] = scraping_enabled
        # If live rows or spot quotes are not yet available, fallback to the last available snapshot
        if scraping_enabled and not result.get("rows"):
            cached = load_last_snapshot()
            if cached:
                result["rows"] = cached.get("rows", [])
                result["is_cached"] = True
                result["cached_from"] = cached.get("last_update")
                cached_prices = cached.get("underlying_prices", {})
                result["underlying_prices"] = {**cached_prices, **(result.get("underlying_prices") or {})}
                cached_details = cached.get("underlying_details", {})
                result["underlying_details"] = {**cached_details, **(result.get("underlying_details") or {})}
                if not result.get("last_update"):
                    result["last_update"] = cached.get("last_update")
            elif scraping_enabled and active_market_indices() and not state.get("scanning"):
                # If no cache and no rows, trigger poll
                threading.Thread(target=poll_once, daemon=True).start()
    # Apply filters after the cached-snapshot fallback too; disabled markets
    # must never be reintroduced by a previous all-markets snapshot.
    enabled_names = {str(item.get("name", "")).strip().upper() for item in active_market_indices()}
    result["rows"] = [row for row in result.get("rows", [])
                      if str(row.get("index", "")).strip().upper() in enabled_names]
    result["underlying_prices"] = {key: value for key, value in result.get("underlying_prices", {}).items()
                                   if str(key).strip().upper() in enabled_names}
    result["underlying_details"] = {key: value for key, value in result.get("underlying_details", {}).items()
                                    if str(key).strip().upper() in enabled_names}
    alert_settings = result.get("midpoint_alerts", DEFAULT_MIDPOINT_ALERTS)
    midpoint_entry = None
    if result.get("enabled") and alert_settings.get("enabled") and not result.get("is_cached"):
        prices = result.get("underlying_prices", {})
        for market in sorted(enabled_names):
            try:
                spot_value = prices.get(market, 0)
                spot = float(spot_value.get("price", spot_value.get("ltp", 0)) if isinstance(spot_value, dict) else spot_value)
            except (TypeError, ValueError):
                continue
            market_rows = [row for row in result.get("rows", []) if str(row.get("index", "")).strip().upper() == market]
            expiries = sorted({str(row.get("expiry", "")).strip() for row in market_rows if row.get("expiry")})
            if expiries:
                market_rows = [row for row in market_rows if str(row.get("expiry", "")).strip() == expiries[0]]
            strikes = sorted({float(row.get("strike", 0)) for row in market_rows if float(row.get("strike", 0) or 0) > 0})
            upper_index = next((i for i, strike in enumerate(strikes) if strike > spot), -1)
            if spot <= 0 or upper_index < 1:
                continue
            lower, upper = strikes[upper_index - 1], strikes[upper_index]
            midpoint = (lower + upper) / 2
            zone_low = midpoint - float(alert_settings.get("below", 20))
            zone_high = midpoint + float(alert_settings.get("above", 30))
            if zone_low <= spot <= zone_high:
                midpoint_entry = {"active": True, "market": market, "spot": spot, "lower": lower, "upper": upper,
                                  "midpoint": midpoint, "zone_low": zone_low, "zone_high": zone_high,
                                  "key": f"{market}|{expiries[0] if expiries else ''}|{lower}|{upper}"}
                break
    result["midpoint_entry"] = midpoint_entry or {"active": False}
    if not result.get("enabled"):
        result["rows"] = []
        result["underlying_prices"] = {}
        result["underlying_details"] = {}
    if section_enabled("pnl"):
        result["last_option_prices"] = {
            key: value for key, value in result.get("last_option_prices", {}).items()
            if str(value.get("index", "")).strip().upper() in enabled_names
        }
    else:
        result["last_option_prices"] = {}
    response = jsonify(result)
    # The standalone dashboard reads the packaged scraper's state across its
    # localhost port. This endpoint is read-only and has no credentialed access.
    response.headers["Access-Control-Allow-Origin"] = "*"
    return response


@app.get("/api/option-chain")
def get_full_option_chain():
    index = str(request.args.get("index", "")).strip().upper()
    expiry = str(request.args.get("expiry", "")).strip()
    if not index:
        return jsonify(error="An index name is required."), 400
    if not section_enabled("pnl"):
        return jsonify(error="Turn on the Position PnL workload to load option chains."), 409
    if not instrument_enabled(index):
        return jsonify(error=f"Turn on {index} in Markets to load its option chain."), 409
    with lock:
        rows = state.get("option_chain_rows") or []
        timestamp = state.get("last_update")
        complete_expiries = dict(state.get("full_chain_expiries") or {})
    if not rows:
        cached = load_last_snapshot() or {}
        rows = cached.get("option_chain_rows") or cached.get("rows") or []
        timestamp = timestamp or cached.get("last_update")
        complete_expiries = cached.get("full_chain_expiries") or {}
    market_rows = [row for row in rows if str(row.get("index", "")).strip().upper() == index
                   and (not expiry or str(row.get("expiry", "")).strip() == expiry)]
    raw_spot = state.get("underlying_prices", {}).get(index, 0)
    if isinstance(raw_spot, dict):
        raw_spot = raw_spot.get("price", raw_spot.get("ltp", 0))
    selected = filter_live_strike_rows(market_rows, raw_spot, int(trading_settings.get("live_strikes_each_side", 3)))
    full_expiries = set(str(x) for x in complete_expiries.get(index, []))
    response = jsonify(index=index, expiry=expiry, rows=selected, last_update=timestamp,
                       count=len(selected), full_chain=(expiry in full_expiries if expiry else bool(full_expiries)))
    response.headers["Access-Control-Allow-Origin"] = "*"
    return response

@app.get("/progress")
def get_progress():
    progress_path = DATA_DIR / "progress.json"
    if progress_path.is_file():
        try:
            return jsonify(json.loads(progress_path.read_text()))
        except Exception:
            return jsonify({"total": 0, "completed": 0, "current_strike": ""})
    return jsonify({"total": 0, "completed": 0, "current_strike": ""})


@app.post("/api/scraping")
def scraping_api():
    global scraping_enabled
    data = request.get_json(force=True)
    requested = bool(data.get("enabled"))
    # Sheets is an optional destination. A stale or unavailable Sheets setup
    # should not prevent the local live dashboard from starting.
    if requested and config.get("sheets", {}).get("enabled"):
        sheet_cfg = config["sheets"]
        missing = [key for key in ("spreadsheet_id", "worksheet", "credentials_file") if not str(sheet_cfg.get(key, "")).strip()]
        if missing:
            log_event("Scraper started without Sheets: missing " + ", ".join(missing), "warning")
        elif not Path(sheet_cfg["credentials_file"]).expanduser().is_file():
            log_event("Scraper started; Sheets credentials file is unavailable", "warning")
        else:
            try:
                import gspread  # noqa: F401
                from google.oauth2.service_account import Credentials  # noqa: F401
            except ImportError:
                log_event("Scraper started; optional Google Sheets dependencies are unavailable", "warning")
    with lock:
        scraping_enabled = requested
        state["running"] = requested
        state["scanning"] = False
    refresh_sec = config.get("refresh_seconds", 2)
    log_event(f"Scraping started; live option chain refreshing every {refresh_sec}s" if requested else "Scraping stopped")
    if scraping_enabled:
        force_scan_event.set()
    else:
        force_scan_event.clear()
    refresh_event.set()
    return jsonify(ok=True, enabled=scraping_enabled)


@app.post("/api/shutdown")
def shutdown_api():
    """Stop scraping and the local server when the desktop app is switched off."""
    global scraping_enabled
    with lock:
        scraping_enabled = False
        state["running"] = False
        state["scanning"] = False
    force_scan_event.clear()
    refresh_event.set()
    log_event("TradeX backend shutdown requested")
    threading.Thread(target=stop_local_server, daemon=True, name="shutdown-server").start()
    return jsonify(ok=True)


@app.post("/api/scan_all_charts")
def api_scan_all_charts():
    def worker():
        try:
            log_event("Starting full scan of all SENSEX strike charts (CE & PE)...")
            from scan_all_strikes_to_sheets import scan_all_strikes_and_update_sheets
            res = scan_all_strikes_and_update_sheets(max_workers=3, push_sheets=True)
            log_event(f"Completed full chart sweep: {res['success_contracts']}/{res['total_contracts']} contracts uploaded to Google Sheets!")
        except Exception as exc:
            log_event(f"Full chart scan failed: {exc}", "error")

    threading.Thread(target=worker, daemon=True, name="scan-all-charts-worker").start()
    return jsonify(ok=True, message="Scan started in background")


def stop_local_server() -> None:
    # Give the HTTP response time to reach the dashboard before shutdown.
    time.sleep(0.35)
    stop_event.set()
    refresh_event.set()
    if http_server is not None:
        http_server.shutdown()


def shutdown_when_dashboard_closes(server: Any) -> None:
    """Stop the local server after all dashboard tabs stop polling it."""
    while not stop_event.wait(2):
        with lock:
            idle_for = time.monotonic() - last_dashboard_activity
        if idle_for >= IDLE_SHUTDOWN_SECONDS:
            stop_event.set()
            refresh_event.set()
            server.shutdown()
            return


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    server = make_server("127.0.0.1", port, app, threaded=True)
    http_server = server
    poller = threading.Thread(target=poll_loop, daemon=True)
    sheets_worker = threading.Thread(target=sheets_loop, daemon=True)
    idle_watcher = threading.Thread(target=shutdown_when_dashboard_closes, args=(server,), daemon=True)
    # Keep the local API available for the desktop toggle, but wait to scrape
    # until the user explicitly switches the backend scraping on.
    if scraping_enabled:
        threading.Thread(target=poll_once, daemon=True, name="initial-poll").start()
    poller.start()
    sheets_worker.start()
    idle_watcher.start()
    try:
        server.serve_forever()
    finally:
        stop_event.set()
        refresh_event.set()
        poller.join(timeout=8)
        sheets_worker.join(timeout=2)
        if hasattr(server, "server_close"):
            server.server_close()
