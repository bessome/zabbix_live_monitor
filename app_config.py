"""Application paths and environment configuration."""
import os
import re
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent
load_dotenv(ROOT / ".env")
DB_PATH = Path(os.environ.get("APP_DB_PATH", ROOT / "instance" / "monitor.db"))
CATEGORIES = ("TV_Amplifires", "Switches", "Modems", "EDFA", "VOIP", "Routers", "UPSs")
SECRET = os.environ.get("APP_SECRET_KEY")
if not SECRET or len(SECRET) < 32:
    raise RuntimeError("Set APP_SECRET_KEY to a random value of at least 32 characters")

DISPLAY_TIMEZONE = os.environ.get("APP_TIMEZONE", "Europe/Tallinn").strip() or "Europe/Tallinn"
try:
    DISPLAY_ZONE = ZoneInfo(DISPLAY_TIMEZONE)
except ZoneInfoNotFoundError as exc:
    raise RuntimeError(f"Unknown APP_TIMEZONE: {DISPLAY_TIMEZONE}") from exc


def format_display_timestamp(timestamp):
    return datetime.fromtimestamp(timestamp, tz=DISPLAY_ZONE).strftime("%Y-%m-%d %H:%M:%S %Z")


def device_display_name(name, address, mac_address=None):
    """Display the interface address and optional inventory MAC with the Zabbix name."""
    name = str(name or "").strip()
    address = str(address or "").strip()
    if not address or address in ("—", "n/a"):
        return name
    mac_address = str(mac_address or "").strip()
    suffix = f" ({mac_address})" if mac_address else ""
    match = re.search(r"(?<![a-zA-Z0-9.:])" + re.escape(address) + r"(?![a-zA-Z0-9.:])", name, re.I)
    if match:
        rest = name[match.end():]
        if suffix and not rest.lstrip().casefold().startswith(suffix.strip().casefold()):
            return name[:match.end()] + suffix + rest
        return name
    return (name + " - " if name else "") + address + suffix
