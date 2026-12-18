"""Device lists, live monitors and modem history routes."""
import asyncio
import ipaddress
import json
import math
import re
import time
from decimal import Decimal, InvalidOperation

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, RedirectResponse

import edfa_service_groups
from app_config import device_display_name
from app_storage import (cmts_for, cmts_list, favorite_devices_for, favorite_ids_for, logged_operation,
                         recent_devices_for, record_recent_device, remove_favorite,
                         save_favorite, setting, snmp_community_for,
                         snmp_write_community_for)
from app_web import add_message, checked_form, render, require_user
from cable_test import CableTestBusy, run_cable_test
from edfa_topology import (LAYOUT_COORDINATE_LIMIT, ROUTE_POINT_LIMIT, load_layout, load_topology,
                           match_devices, save_layout)
from mac_vendors import lookup_macs
from modem_reboot import RebootBusy, logged_reboot, reboot_modem, reboot_via_cmts
from modem_status import status_for as modem_status_for
from ping_monitor import snapshot_for
from snmp_monitor import (display_modem_values, snapshot_for as snmp_snapshot_for,
                          uptime_for)
from switch_monitor import (DEFAULT_EXCLUDED_NAMES, mac_ports_for, parse_excluded_names,
                            snapshot_for as switch_snapshot_for, traffic_for)
from zabbix_service import (amplifier_list_optical_levels, category_filter, clear_caches,
                             edfa_levels, ups_levels,
                             device_descriptions, host_rows,
                             modem_list_levels,
                             modem_channel_definitions, modem_overview_definitions,
                             modem_restarts_count_24h, modem_restarts_item,
                             normalize_device_search, optical_power_definitions,
                             ping_loss_definition, switch_pvid_items, switch_port_pvid,
                             zabbix_call)

router = APIRouter()
HISTORY_PERIODS = {"1h": 3600, "12h": 43200, "24h": 86400,
                   "2d": 172800, "14d": 1209600}
HISTORY_PAGE_SIZE = 50000


@router.post("/api/devices/{category}/{host_id}/modem-reboot")
async def device_modem_reboot(request: Request, category: str, host_id: str):
    user = require_user(request, api=True)
    if category != "Modems":
        raise HTTPException(404)
    if user["role"] not in ("execute", "admin"):
        raise HTTPException(403)
    form = await checked_form(request)
    method = str(form.get("method", "snmp"))
    if method not in ("snmp", "cmts"):
        raise HTTPException(422, "Неизвестный способ перезагрузки.")
    try:
        rows = await asyncio.to_thread(host_rows, category)
        device = next((row for row in rows if row["id"] == host_id), None)
        if device is None:
            raise HTTPException(404)
        if method == "cmts":
            configs = [cmts_for(row["id"]) for row in cmts_list()]
            result = await reboot_via_cmts(user, [row for row in configs if row], device=device)
        else:
            result = await logged_reboot(user, device.get("name") or host_id,
                                         device["snmp_address"], device["snmp_port"],
                                         snmp_write_community_for("Modems"),
                                         "SNMP / Zabbix host " + host_id, reboot_modem)
    except RebootBusy as exc:
        return JSONResponse({"error": str(exc)}, status_code=409)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=422)
    except (RuntimeError, OSError, asyncio.TimeoutError) as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.get("/api/devices/{category}/{host_id}/modem-status")
async def modem_status(request: Request, category: str, host_id: str):
    require_user(request, api=True)
    if category != "Modems":
        raise HTTPException(404)
    try:
        rows = await asyncio.to_thread(host_rows, category)
        device = next((row for row in rows if row["id"] == host_id), None)
        if device is None:
            raise HTTPException(404)
        configs = [cmts_for(row["id"]) for row in cmts_list()]
        result = await modem_status_for([row for row in configs if row], device=device)
    except (RuntimeError, ValueError) as exc:
        result = {"status": None, "error": str(exc)}
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


def device_http_url(device):
    """Use only a literal interface IP when linking to a device's web UI."""
    for value in (device.get("interface_ip"), device.get("address"),
                  device.get("snmp_address")):
        try:
            ip = ipaddress.ip_address(value)
        except ValueError:
            continue
        return f"http://[{ip.compressed}]" if ip.version == 6 else f"http://{ip.compressed}"
    return None


def plot_points(points, max_points=1200):
    """Keep each time bucket's low and high value for a compact graph."""
    if len(points) <= max_points:
        return points
    bucket_count = (max_points - 2) // 2
    bucket_size = math.ceil((len(points) - 2) / bucket_count)
    reduced = [points[0]]
    for start in range(1, len(points) - 1, bucket_size):
        end = min(start + bucket_size, len(points) - 1)
        lowest = min(range(start, end), key=lambda index: points[index]["value"])
        highest = max(range(start, end), key=lambda index: points[index]["value"])
        reduced.extend(points[index] for index in sorted({lowest, highest}))
    reduced.append(points[-1])
    return reduced


async def numeric_history(item, period, now=None):
    value_type = int(item.get("value_type", 0))
    if value_type not in (0, 3):
        raise HTTPException(422, "Для этого item нет числовой истории.")
    now = int(time.time()) if now is None else now
    from_time = now - HISTORY_PERIODS[period]
    if period == "14d":
        trends = await asyncio.to_thread(zabbix_call, "trend.get", {
            "output": ["clock", "value_avg"], "itemids": [item["id"]],
            "time_from": from_time, "time_till": now, "limit": 500,
        })
        trend_points = []
        for row in trends:
            try:
                timestamp = int(row["clock"])
                value = float(row["value_avg"])
            except (KeyError, TypeError, ValueError):
                continue
            if math.isfinite(value):
                trend_points.append({"time": timestamp, "value": value})
        if trend_points:
            return {"label": item["label"], "units": item["units"],
                    "period": period, "from": from_time, "to": now,
                    "aggregation": "hourly_average",
                    "points": sorted(trend_points, key=lambda point: point["time"])}
    history = []
    cursor = now
    while cursor >= from_time:
        page = await asyncio.to_thread(zabbix_call, "history.get", {
            "output": ["clock", "value"], "itemids": [item["id"]],
            "history": value_type, "time_from": from_time, "time_till": cursor,
            "sortfield": "clock", "sortorder": "DESC", "limit": HISTORY_PAGE_SIZE,
        })
        history.extend(page)
        if len(page) < HISTORY_PAGE_SIZE:
            break
        cursor = int(page[-1]["clock"]) - 1
    points = []
    for row in reversed(history):
        try:
            timestamp = int(row["clock"])
            value = float(row["value"])
        except (KeyError, TypeError, ValueError):
            continue
        if math.isfinite(value):
            points.append({"time": timestamp, "value": value})
    return {"label": item["label"], "units": item["units"],
            "period": period, "from": from_time, "to": now,
            "points": plot_points(points)}

@router.get("/devices/{category}")
def devices(request: Request, category: str):
    require_user(request)
    mode, ids = category_filter(category)
    return render(request, "devices.html", category=category,
                   mode=mode, configured=bool(ids),
                   layout_coordinate_limit=LAYOUT_COORDINATE_LIMIT,
                   route_point_limit=ROUTE_POINT_LIMIT,
                   cmts=cmts_list() if category == "Modems" else [])


@router.get("/favorites")
def favorites_page(request: Request):
    user = require_user(request)
    favorites = favorite_devices_for(user["id"])
    recent = recent_devices_for(user["id"])
    saved_modems = [device for device in favorites + recent if device["category"] == "Modems"]
    if saved_modems:
        try:
            modems = host_rows("Modems")
        except RuntimeError:
            modems = []
        mac_addresses = {modem["id"]: modem.get("mac_address") for modem in modems}
        for device in saved_modems:
            device["mac_address"] = mac_addresses.get(device["host_id"])
    favorite_ids = {device["host_id"] for device in favorites}
    return render(request, "favorites.html", favorites=favorites, recent=recent,
                  favorite_ids=favorite_ids)


@router.post("/api/favorites/{category}/{host_id}")
async def set_favorite(request: Request, category: str, host_id: str):
    user = require_user(request, api=True)
    category_filter(category)
    form = await checked_form(request)
    action = str(form.get("action", ""))
    if action == "remove":
        remove_favorite(user["id"], host_id)
        return JSONResponse({"favorite": False}, headers={"Cache-Control": "no-store"})
    if action != "add":
        raise HTTPException(400, "Invalid favorite action")
    try:
        devices = await asyncio.to_thread(host_rows, category)
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    device = next((row for row in devices if row["id"] == host_id), None)
    if device is None:
        raise HTTPException(404)
    save_favorite(user["id"], device, category)
    return JSONResponse({"favorite": True}, headers={"Cache-Control": "no-store"})


async def edfa_topology_response(user):
    try:
        topology = await asyncio.to_thread(load_topology)
    except (OSError, ValueError):
        return JSONResponse({"error": "Не удалось загрузить схему EDFA."}, status_code=503)
    rows = []
    levels = {}
    error = None
    try:
        rows = await asyncio.to_thread(host_rows, "EDFA")
        if rows:
            levels = await asyncio.to_thread(edfa_levels, [row["id"] for row in rows])
    except RuntimeError as exc:
        error = str(exc)
    favorite_ids = favorite_ids_for(user["id"])
    rows = [
        {**row, "display_name": device_display_name(row.get("name"), row.get("address")),
         "edfa_levels": levels.get(row["id"]), "favorite": row["id"] in favorite_ids}
        for row in rows
    ]
    matches = match_devices(topology["nodes"], rows)
    linked_ids = {row["id"] for row in matches.values()}
    layout, edge_routes, ports, edge_styles = load_layout(topology)
    return {
        "title": topology["title"], "description": topology["description"],
        "roots": topology["roots"],
        "layout": layout, "edge_routes": edge_routes, "ports": ports, "edge_styles": edge_styles,
        "nodes": [{"id": node["id"], "type": node["type"], "label": node["label"],
                   "placement": node.get("placement"), "outputs": node.get("outputs"),
                   **({"address_label": node["site"] + (f" - {node['number']}" if node.get("number") is not None else "")}
                      if node["type"] == "edfa" else {}),
                   **({"left_input": node["left_input"], "output_side": node["output_side"]}
                      if node["type"] == "tv_switch" else {}),
                   "device": matches.get(node["id"])} for node in topology["nodes"]],
        "edges": [{"id": edge["id"], "source": edge["source"], "target": edge["target"],
                   "source_branch": edge.get("source_branch"),
                   **({"target_port": edge["target_port"]} if "target_port" in edge else {})}
                  for edge in topology["edges"]],
        "unplaced": [row for row in rows if row["id"] not in linked_ids],
        "error": error, "updated_at": int(time.time()),
    }


@router.get("/api/devices/EDFA/topology/{node_id}/amplifiers")
async def edfa_downstream_amplifiers(request: Request, node_id: str):
    require_user(request, api=True)
    try:
        topology = await asyncio.to_thread(load_topology)
        node = next((node for node in topology["nodes"] if node["id"] == node_id
                     and node["type"] == "edfa"), None)
        if node is None:
            raise HTTPException(404)
        group = edfa_service_groups.topology_group_name(node).casefold()
        catalogue = await asyncio.to_thread(host_rows, "TV_Amplifires")
        via_pon = await asyncio.to_thread(edfa_service_groups.via_pon_addresses, group, catalogue)
    except (OSError, ValueError, RuntimeError) as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    hosts = [row for row in catalogue if any(name.casefold() == group for name in row.get("groups", []))]
    try:
        readings = await asyncio.to_thread(amplifier_list_optical_levels, [row["id"] for row in hosts],
                                           include_raw=True) if hosts else {}
    except RuntimeError:
        readings = {}
    amplifiers = []
    for row in hosts:
        name = re.sub(r"^Tallinn[_\s,]+", "", row["name"], flags=re.I)
        for address in {row.get("address"), row.get("interface_ip")} - {None, "", "—"}:
            name = re.sub(r"\s+(?:-\s*)?" + re.escape(address) + r"\s*$", "", name)
        label = " ".join(name.replace("_", " ").split()) or row["name"]
        amplifiers.append({"id": row["id"], "name": label, "optical_level": readings.get(row["id"])})
    amplifiers.extend({"name": address, "via_pon": True} for address in via_pon)
    return JSONResponse({"amplifiers": amplifiers}, headers={"Cache-Control": "no-store"})


@router.post("/api/devices/EDFA/topology-layout")
async def update_edfa_topology_layout(request: Request):
    user = require_user(request, api=True)
    if user["role"] != "admin":
        raise HTTPException(403)
    form = await checked_form(request)
    raw = form.get("positions")
    raw_routes = form.get("edge_routes")
    raw_ports = form.get("ports")
    raw_styles = form.get("edge_styles")
    if (not isinstance(raw, str) or len(raw) > 32768
            or any(value is not None and (not isinstance(value, str) or len(value) > limit)
                   for value, limit in ((raw_routes, 65536), (raw_ports, 16384), (raw_styles, 8192)))):
        raise HTTPException(422, "Некорректный формат расположения.")
    try:
        positions = json.loads(raw)
        edge_routes = json.loads(raw_routes) if raw_routes is not None else None
        ports = json.loads(raw_ports) if raw_ports is not None else None
        edge_styles = json.loads(raw_styles) if raw_styles is not None else None
        if any(raw_value is not None and not isinstance(value, dict)
               for raw_value, value in ((raw_routes, edge_routes), (raw_ports, ports), (raw_styles, edge_styles))):
            raise ValueError("Invalid layout data")
    except ValueError as exc:
        raise HTTPException(422, "Некорректный формат расположения.") from exc
    try:
        topology = await asyncio.to_thread(load_topology)
    except (OSError, ValueError) as exc:
        raise HTTPException(503, "Не удалось загрузить схему EDFA.") from exc
    try:
        await asyncio.to_thread(save_layout, positions, edge_routes, ports, edge_styles, topology)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    result = {"layout": positions}
    if edge_routes is not None:
        result["edge_routes"] = edge_routes
    if ports is not None:
        result["ports"] = ports
    if edge_styles is not None:
        result["edge_styles"] = edge_styles
    return result


@router.get("/api/devices/{category}")
async def devices_api(request: Request, category: str, q: str = "",
                       page: int = 1, per_page: int = 50, view: str = "list",
                       ids: str | None = None, sort_by: str = "name", sort_dir: str = "asc"):
    user = require_user(request, api=True)
    category_filter(category)
    if category == "EDFA" and view == "topology":
        return await edfa_topology_response(user)
    allowed_sorts = {"name"}
    if category == "TV_Amplifires":
        allowed_sorts.add("level")
    elif category == "EDFA":
        allowed_sorts.update(("output", "input"))
    elif category == "Modems":
        allowed_sorts.update(("us", "ds", "ds_snr"))
    elif category == "UPSs":
        allowed_sorts.update(("load", "battery", "autonomy", "ups_state", "temperature"))
    if sort_by not in allowed_sorts or sort_dir not in ("asc", "desc"):
        raise HTTPException(422, "Invalid sort parameters")
    if page < 1 or per_page not in (25, 50, 100, 250) or view not in ("list", "tree"):
        raise HTTPException(422, "Invalid pagination parameters")
    selected_ids = None if ids is None else set(part.strip() for part in ids.split(",") if part.strip())
    if selected_ids is not None and len(selected_ids) > 5:
        raise HTTPException(422, "Select up to 5 devices")
    try:
        rows = await asyncio.to_thread(host_rows, category)
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    rows = [{**row, "display_name": device_display_name(
        row.get("name"), row.get("address"), row.get("mac_address"))}
            for row in rows]
    if category == "EDFA" and rows:
        try:
            topology = await asyncio.to_thread(load_topology)
        except (OSError, ValueError):
            topology = None
        if topology:
            nodes_by_host = {device["id"]: node_id for node_id, device
                             in match_devices(topology["nodes"], rows).items()}
            for row in rows:
                if row["id"] in nodes_by_host:
                    row["edfa_node_id"] = nodes_by_host[row["id"]]
    query = normalize_device_search(q.strip()[:100])
    if selected_ids is not None:
        rows = [row for row in rows if row["id"] in selected_ids]
    elif query:
        rows = [row for row in rows if any(
            query in normalize_device_search(str(row[field]))
            for field in ("name", "technical_name", "address")) or
            (view == "tree" and any(query in normalize_device_search(group)
                                    for group in row.get("groups", [])))]
    all_optical_levels = None
    all_device_levels = None
    if category in ("EDFA", "Modems", "UPSs"):
        rows = sorted(rows, key=lambda row: (normalize_device_search(row["name"]), row["id"]),
                      reverse=sort_by == "name" and sort_dir == "desc")
        if sort_by != "name":
            try:
                all_device_levels = await asyncio.to_thread(
                    {"EDFA": edfa_levels, "Modems": modem_list_levels, "UPSs": ups_levels}[category],
                    [row["id"] for row in rows],
                    **({"include_raw": True, "metric": sort_by} if category == "Modems" else {}))
            except RuntimeError as exc:
                return JSONResponse({"error": str(exc)}, status_code=503)
            values = {}
            for host_id, levels in all_device_levels.items():
                metric = levels.get(sort_by) or {}
                try:
                    value = Decimal(str(metric.get("raw_value", metric.get("value"))))
                except InvalidOperation:
                    continue
                if value.is_finite():
                    values[host_id] = value
            rows = (sorted((row for row in rows if row["id"] in values),
                           key=lambda row: values[row["id"]], reverse=sort_dir == "desc")
                    + [row for row in rows if row["id"] not in values])
    if category == "TV_Amplifires":
        for row in rows:
            row["edfa_membership"] = ", ".join(edfa_service_groups.amplifier_edfa_names(row.get("groups", [])))
        rows = sorted(rows, key=lambda row: (normalize_device_search(row["name"]), row["id"]),
                      reverse=sort_by == "name" and sort_dir == "desc")
        if sort_by == "level":
            try:
                all_optical_levels = await asyncio.to_thread(
                    amplifier_list_optical_levels, [row["id"] for row in rows], include_raw=True)
            except RuntimeError as exc:
                return JSONResponse({"error": str(exc)}, status_code=503)
            values = {}
            for host_id, metric in all_optical_levels.items():
                try:
                    value = Decimal(str(metric.get("raw_value", metric.get("value"))))
                except InvalidOperation:
                    continue
                if value.is_finite():
                    values[host_id] = value
            rows = (sorted((row for row in rows if row["id"] in values),
                           key=lambda row: values[row["id"]], reverse=sort_dir == "desc")
                    + [row for row in rows if row["id"] not in values])
    total = len(rows)
    if view == "tree":
        favorite_ids = favorite_ids_for(user["id"])
        if category == "TV_Amplifires":
            rows = [{**row, "edfa_editable": edfa_service_groups.is_edfa_amplifier(
                row["name"], row.get("groups", [])) and bool(edfa_service_groups.host_buildings(
                    row["name"], row.get("technical_name", "")))} for row in rows]
        return {"devices": [{**row, "favorite": row["id"] in favorite_ids,
                             **({"optical_level": all_optical_levels.get(row["id"])}
                                if all_optical_levels is not None else {})}
                            for row in rows],
                "total": total, "updated_at": int(time.time())}
    pages = max(1, (total + per_page - 1) // per_page)
    page = min(page, pages)
    start = (page - 1) * per_page
    visible = rows[start:start + per_page]
    try:
        host_ids = [row["id"] for row in visible]
        edfa_values = {}
        ups_values = {}
        if category == "Modems":
            # The catalogue query above contains only the sorting metric.
            # Fetch every visible column only after choosing this page's hosts.
            modem_levels = await asyncio.to_thread(modem_list_levels, host_ids)
            optical_levels = {}
            descriptions = {}
        elif category == "TV_Amplifires":
            modem_levels = {}
            optical_levels = (all_optical_levels if all_optical_levels is not None else
                              await asyncio.to_thread(amplifier_list_optical_levels, host_ids))
            descriptions = await asyncio.to_thread(device_descriptions, host_ids)
        elif category == "EDFA":
            modem_levels, optical_levels, descriptions = {}, {}, {}
            edfa_values = (all_device_levels if all_device_levels is not None else
                           await asyncio.to_thread(edfa_levels, host_ids))
        elif category == "UPSs":
            modem_levels, optical_levels, descriptions = {}, {}, {}
            ups_values = (all_device_levels if all_device_levels is not None else
                          await asyncio.to_thread(ups_levels, host_ids))
        else:
            modem_levels = {}
            optical_levels = {}
            descriptions = await asyncio.to_thread(device_descriptions, host_ids)
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    favorite_ids = favorite_ids_for(user["id"])
    devices_with_description = [
        {**row, "device_description": descriptions.get(row["id"]),
         "modem_levels": modem_levels.get(row["id"]) if category == "Modems" else None,
         "optical_level": optical_levels.get(row["id"]) if category == "TV_Amplifires" else None,
         "edfa_levels": edfa_values.get(row["id"]) if category == "EDFA" else None,
         "ups_levels": ups_values.get(row["id"]) if category == "UPSs" else None,
         "favorite": row["id"] in favorite_ids}
        for row in visible
    ]
    return {"devices": devices_with_description, "total": total,
            "page": page, "per_page": per_page, "pages": pages,
            "updated_at": int(time.time())}


@router.get("/api/devices/{category}/summaries")
async def device_summaries(request: Request, category: str, ids: str = ""):
    require_user(request, api=True)
    category_filter(category)
    host_ids = list(dict.fromkeys(part.strip() for part in ids.split(",") if part.strip()))
    if not host_ids or len(host_ids) > 100:
        raise HTTPException(422, "Request 1–100 device IDs")
    try:
        rows = await asyncio.to_thread(host_rows, category)
        visible_ids = {row["id"] for row in rows}
        if any(host_id not in visible_ids for host_id in host_ids):
            raise HTTPException(404)
        if category == "Modems":
            levels = await asyncio.to_thread(modem_list_levels, host_ids)
            summaries = {host_id: {"modem_levels": levels.get(host_id)}
                         for host_id in host_ids}
        elif category == "TV_Amplifires":
            levels = await asyncio.to_thread(amplifier_list_optical_levels, host_ids, include_raw=True)
            descriptions = await asyncio.to_thread(device_descriptions, host_ids)
            summaries = {host_id: {"optical_level": levels.get(host_id),
                                   "device_description": descriptions.get(host_id)}
                         for host_id in host_ids}
        elif category == "EDFA":
            levels = await asyncio.to_thread(edfa_levels, host_ids)
            summaries = {host_id: {"edfa_levels": levels.get(host_id)} for host_id in host_ids}
        elif category == "UPSs":
            levels = await asyncio.to_thread(ups_levels, host_ids)
            summaries = {host_id: {"ups_levels": levels.get(host_id)} for host_id in host_ids}
        else:
            descriptions = await asyncio.to_thread(device_descriptions, host_ids)
            summaries = {host_id: {"device_description": descriptions.get(host_id)}
                         for host_id in host_ids}
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    return JSONResponse({"summaries": summaries}, headers={"Cache-Control": "no-store"})


@router.get("/devices/{category}/{host_id}")
async def device_detail(request: Request, category: str, host_id: str):
    user = require_user(request)
    category_filter(category)
    try:
        rows = await asyncio.to_thread(host_rows, category)
    except RuntimeError as exc:
        raise HTTPException(503, str(exc)) from exc
    device = next((row for row in rows if row["id"] == host_id), None)
    if device is None:
        raise HTTPException(404)
    try:
        if category == "TV_Amplifires":
            optical_levels = await asyncio.to_thread(amplifier_list_optical_levels, [host_id])
        else:
            optical_levels = {}
        descriptions = await asyncio.to_thread(device_descriptions, [host_id])
    except RuntimeError as exc:
        raise HTTPException(503, str(exc)) from exc
    device = {**device, "device_description": descriptions.get(host_id),
              "optical_level": optical_levels.get(host_id)}
    record_recent_device(user["id"], device, category)
    return render(request, "device.html", category=category, device=device,
                  favorite=host_id in favorite_ids_for(user["id"]),
                  device_http_url=device_http_url(device))


@router.get("/devices/TV_Amplifires/{host_id}/edfa")
def amplifier_edfa_page(request: Request, host_id: str):
    require_user(request)
    try:
        options = edfa_service_groups.assignment_options(host_id)
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(503, str(exc)) from exc
    return render(request, "amplifier_edfa.html", options=options)


def _bulk_edfa_host_ids(request):
    ids = list(dict.fromkeys(request.query_params.getlist("id")))
    if not 1 <= len(ids) <= 250 or any(not host_id.isascii() or not host_id.isdecimal()
                                       or len(host_id) > 20 for host_id in ids):
        raise HTTPException(400, "Выберите от 1 до 250 TV-усилителей.")
    return ids


@router.get("/devices/TV_Amplifires/edfa/bulk")
def bulk_amplifier_edfa_page(request: Request):
    require_user(request)
    try:
        options = edfa_service_groups.bulk_assignment_options(_bulk_edfa_host_ids(request))
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(503, str(exc)) from exc
    return render(request, "amplifier_edfa_bulk.html", options=options)


@router.post("/devices/TV_Amplifires/edfa/bulk")
async def update_bulk_amplifier_edfa(request: Request):
    user = require_user(request)
    form = await checked_form(request)
    addresses = {host_id: str(form.get(f"address_{host_id}", ""))
                 for host_id in _bulk_edfa_host_ids(request)}
    try:
        count = await asyncio.to_thread(edfa_service_groups.assign_addresses, user, addresses,
                                        str(form.get("group_id", "")))
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    except (ValueError, RuntimeError) as exc:
        add_message(request, str(exc), "error")
        return RedirectResponse(f"{request.url.path}?{request.url.query}", status_code=303)
    finally:
        clear_caches()
    add_message(request, f"Назначение EDFA сохранено. Усилителей по выбранным адресам: {count}.")
    return RedirectResponse("/devices/TV_Amplifires", status_code=303)


@router.post("/devices/TV_Amplifires/{host_id}/edfa")
async def update_amplifier_edfa(request: Request, host_id: str):
    user = require_user(request)
    form = await checked_form(request)
    address = str(form.get("address", ""))
    group_id = str(form.get("group_id", ""))
    try:
        count = await asyncio.to_thread(edfa_service_groups.assign_addresses, user, {host_id: address}, group_id)
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    except (ValueError, RuntimeError) as exc:
        add_message(request, str(exc), "error")
        return RedirectResponse(request.url.path, status_code=303)
    finally:
        clear_caches()
    add_message(request, f"Назначение EDFA для {address} сохранено. Хостов по адресу: {count}.")
    return RedirectResponse("/devices/TV_Amplifires", status_code=303)


@router.get("/api/devices/{category}/{host_id}/ping")
async def device_ping(request: Request, category: str, host_id: str):
    require_user(request, api=True)
    category_filter(category)
    try:
        rows = await asyncio.to_thread(host_rows, category)
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    device = next((row for row in rows if row["id"] == host_id), None)
    if device is None:
        raise HTTPException(404)
    try:
        snapshot = snapshot_for(host_id, device["address"])
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=422)
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    return JSONResponse(snapshot, headers={"Cache-Control": "no-store"})


@router.get("/api/devices/{category}/{host_id}/uptime")
async def device_uptime(request: Request, category: str, host_id: str):
    require_user(request, api=True)
    category_filter(category)
    try:
        rows = await asyncio.to_thread(host_rows, category)
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    device = next((row for row in rows if row["id"] == host_id), None)
    if device is None:
        raise HTTPException(404)
    try:
        seconds = await uptime_for(host_id, device["snmp_address"],
                                   device["snmp_port"], snmp_community_for(category))
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    return JSONResponse({"seconds": seconds}, headers={"Cache-Control": "no-store"})


@router.get("/api/devices/{category}/{host_id}/modem-channels")
async def modem_channels(request: Request, category: str, host_id: str):
    require_user(request, api=True)
    if category != "Modems":
        raise HTTPException(404)
    try:
        rows = await asyncio.to_thread(host_rows, category)
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    device = next((row for row in rows if row["id"] == host_id), None)
    if device is None:
        raise HTTPException(404)
    definitions = []
    try:
        definitions = await asyncio.to_thread(modem_channel_definitions, host_id)
        community = snmp_community_for(category)
        result = await snmp_snapshot_for(host_id, device["snmp_address"],
                                         device["snmp_port"], community, definitions)
    except (RuntimeError, ValueError) as exc:
        return JSONResponse({"error": str(exc), "items": display_modem_values(definitions, [])},
                            status_code=503)
    return JSONResponse({**result, "items": display_modem_values(definitions, result["items"])},
                        headers={"Cache-Control": "no-store"})


@router.get("/api/devices/{category}/{host_id}/modem-restarts")
async def modem_restarts(request: Request, category: str, host_id: str):
    require_user(request, api=True)
    if category != "Modems":
        raise HTTPException(404)
    try:
        rows = await asyncio.to_thread(host_rows, category)
        if not any(row["id"] == host_id for row in rows):
            raise HTTPException(404)
        item = await asyncio.to_thread(modem_restarts_item, host_id)
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    count_24h = None
    if item is not None:
        try:
            count_24h = await asyncio.to_thread(modem_restarts_count_24h,
                                                host_id, item)
        except RuntimeError:
            pass
    return JSONResponse({"item": item, "count_24h": count_24h},
                        headers={"Cache-Control": "no-store"})


@router.get("/api/devices/{category}/{host_id}/switch-ports")
async def switch_ports(request: Request, category: str, host_id: str):
    require_user(request, api=True)
    if category != "Switches":
        raise HTTPException(404)
    try:
        rows = await asyncio.to_thread(host_rows, category)
        device = next((row for row in rows if row["id"] == host_id), None)
        if device is None:
            raise HTTPException(404)
        community = snmp_community_for(category)
        excluded_names = parse_excluded_names(
            setting("switch_port_exclude", DEFAULT_EXCLUDED_NAMES))
        result = await switch_snapshot_for(host_id, device["snmp_address"],
                                           device["snmp_port"], community,
                                           excluded_names)
    except (RuntimeError, ValueError) as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.get("/api/devices/{category}/{host_id}/switch-ports/{if_index}/traffic")
async def switch_port_traffic(request: Request, category: str, host_id: str,
                              if_index: int):
    require_user(request, api=True)
    if category != "Switches":
        raise HTTPException(404)
    try:
        rows = await asyncio.to_thread(host_rows, category)
        device = next((row for row in rows if row["id"] == host_id), None)
        if device is None:
            raise HTTPException(404)
        community = snmp_community_for(category)
        excluded_names = parse_excluded_names(
            setting("switch_port_exclude", DEFAULT_EXCLUDED_NAMES))
        snapshot = await switch_snapshot_for(host_id, device["snmp_address"],
                                             device["snmp_port"], community,
                                             excluded_names)
        if not any(port["index"] == if_index for port in snapshot["ports"]):
            raise HTTPException(404)
        result = await traffic_for(host_id, if_index, device["snmp_address"],
                                   device["snmp_port"], community)
    except (RuntimeError, ValueError) as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.get("/api/devices/{category}/{host_id}/switch-ports/{if_index}/details")
async def switch_port_details(request: Request, category: str, host_id: str, if_index: int):
    require_user(request, api=True)
    if category != "Switches":
        raise HTTPException(404)
    try:
        rows = await asyncio.to_thread(host_rows, category)
        device = next((row for row in rows if row["id"] == host_id), None)
        if device is None:
            raise HTTPException(404)
        community = snmp_community_for(category)
        excluded_names = parse_excluded_names(
            setting("switch_port_exclude", DEFAULT_EXCLUDED_NAMES))
        snapshot = await switch_snapshot_for(host_id, device["snmp_address"],
                                             device["snmp_port"], community, excluded_names)
        selected = next((port for port in snapshot["ports"] if port["index"] == if_index), None)
        if selected is None:
            raise HTTPException(404)
    except (RuntimeError, ValueError) as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    items, macs = await asyncio.gather(
        asyncio.to_thread(switch_pvid_items, host_id),
        mac_ports_for(host_id, device["snmp_address"], device["snmp_port"], community),
        return_exceptions=True)
    result = {"pvid": None, "macs": None, "more_macs": False, "macs_truncated": False}
    if isinstance(macs, Exception):
        result["mac_error"] = str(macs)
        bridge_ports = {}
    else:
        addresses = macs["ports"].get(if_index, [])
        result.update(macs=addresses[:5], more_macs=len(addresses) > 5,
                      macs_truncated=macs["truncated"])
        result["mac_details"] = await asyncio.to_thread(lookup_macs, addresses[:5])
        bridge_ports = macs["bridge_ports"]
    if isinstance(items, Exception):
        result["pvid_error"] = str(items)
    else:
        result["pvid"] = switch_port_pvid(items, if_index, selected["name"], bridge_ports)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.post("/api/devices/{category}/{host_id}/switch-ports/{if_index}/cable-test")
async def switch_cable_test(request: Request, category: str, host_id: str, if_index: int):
    user = require_user(request, api=True)
    if category != "Switches":
        raise HTTPException(404)
    if user["role"] not in ("execute", "admin"):
        raise HTTPException(403)
    await checked_form(request)
    try:
        rows = await asyncio.to_thread(host_rows, category)
        device = next((row for row in rows if row["id"] == host_id), None)
        if device is None:
            raise HTTPException(404)
        read_community = snmp_community_for(category)
        write_community = snmp_write_community_for(category)
        excluded_names = parse_excluded_names(
            setting("switch_port_exclude", DEFAULT_EXCLUDED_NAMES))
        snapshot = await switch_snapshot_for(host_id, device["snmp_address"],
                                             device["snmp_port"], read_community,
                                             excluded_names)
        selected = next((port for port in snapshot["ports"]
                         if port["index"] == if_index), None)
        if selected is None:
            raise HTTPException(404)
        target = (f"{device.get('name') or host_id} (ID {host_id}, {device['snmp_address']}) · "
                  f"порт {selected['name']} (ifIndex {if_index})")
        with logged_operation(user, "cable_test", target):
            result = await run_cable_test(host_id, device["snmp_address"],
                                          device["snmp_port"], read_community,
                                          write_community, selected["name"])
    except CableTestBusy:
        return JSONResponse({"error": "На этом коммутаторе уже идёт тест кабеля."},
                            status_code=409)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=422)
    except (RuntimeError, OSError) as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.get("/api/devices/{category}/{host_id}/ups-levels")
async def ups_current(request: Request, category: str, host_id: str):
    require_user(request, api=True)
    if category != "UPSs":
        raise HTTPException(404)
    try:
        rows = await asyncio.to_thread(host_rows, category)
        if not any(row["id"] == host_id for row in rows):
            raise HTTPException(404)
        levels = (await asyncio.to_thread(ups_levels, [host_id])).get(host_id, {})
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc), "items": []}, status_code=503)
    return JSONResponse({"items": [levels[key] for key in ("load", "battery", "autonomy", "ups_state", "temperature")
                                   if key in levels],
                         "updated_at": int(time.time())}, headers={"Cache-Control": "no-store"})


@router.get("/api/devices/{category}/{host_id}/ups-levels/{item_id}/history")
async def ups_history(request: Request, category: str, host_id: str, item_id: str, period: str = "1h"):
    require_user(request, api=True)
    if category != "UPSs":
        raise HTTPException(404)
    if period not in HISTORY_PERIODS:
        raise HTTPException(422, "Неверный период графика.")
    try:
        rows = await asyncio.to_thread(host_rows, category)
        if not any(row["id"] == host_id for row in rows):
            raise HTTPException(404)
        levels = (await asyncio.to_thread(ups_levels, [host_id])).get(host_id, {})
        item = next((entry for entry in levels.values() if entry["id"] == item_id), None)
        if item is None:
            raise HTTPException(404)
        result = await numeric_history(item, period)
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.get("/api/devices/{category}/{host_id}/edfa-levels")
async def edfa_current(request: Request, category: str, host_id: str):
    require_user(request, api=True)
    if category != "EDFA":
        raise HTTPException(404)
    try:
        rows = await asyncio.to_thread(host_rows, category)
        if not any(row["id"] == host_id for row in rows):
            raise HTTPException(404)
        levels = (await asyncio.to_thread(edfa_levels, [host_id])).get(host_id, {})
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc), "items": []}, status_code=503)
    return JSONResponse({"items": [levels[key] for key in ("output", "input") if key in levels],
                         "updated_at": int(time.time())}, headers={"Cache-Control": "no-store"})


@router.get("/api/devices/{category}/{host_id}/edfa-levels/{item_id}/history")
async def edfa_history(request: Request, category: str, host_id: str, item_id: str, period: str = "1h"):
    require_user(request, api=True)
    if category != "EDFA":
        raise HTTPException(404)
    if period not in HISTORY_PERIODS:
        raise HTTPException(422, "Неверный период графика.")
    try:
        rows = await asyncio.to_thread(host_rows, category)
        if not any(row["id"] == host_id for row in rows):
            raise HTTPException(404)
        levels = (await asyncio.to_thread(edfa_levels, [host_id])).get(host_id, {})
        item = next((entry for entry in levels.values() if entry["id"] == item_id), None)
        if item is None:
            raise HTTPException(404)
        result = await numeric_history(item, period)
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.get("/api/devices/{category}/{host_id}/optical-power")
async def optical_power(request: Request, category: str, host_id: str):
    require_user(request, api=True)
    if category != "TV_Amplifires":
        raise HTTPException(404)
    definitions = []
    try:
        rows = await asyncio.to_thread(host_rows, category)
        device = next((row for row in rows if row["id"] == host_id), None)
        if device is None:
            raise HTTPException(404)
        definitions = await asyncio.to_thread(optical_power_definitions, host_id)
        community = snmp_community_for(category)
        result = await snmp_snapshot_for(host_id, device["snmp_address"],
                                         device["snmp_port"], community, definitions)
    except (RuntimeError, ValueError) as exc:
        return JSONResponse({"error": str(exc), "items": [
            {"id": item["id"], "label": item["label"], "value": None,
             "units": item["units"]} for item in definitions
        ]}, status_code=503)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.get("/api/devices/{category}/{host_id}/modem-channels/{item_id}/history")
async def modem_channel_history(request: Request, category: str, host_id: str,
                                item_id: str, period: str = "1h"):
    require_user(request, api=True)
    if category != "Modems":
        raise HTTPException(404)
    if period not in HISTORY_PERIODS:
        raise HTTPException(422, "Неверный период графика.")
    try:
        rows = await asyncio.to_thread(host_rows, category)
        if not any(row["id"] == host_id for row in rows):
            raise HTTPException(404)
        definitions = await asyncio.to_thread(modem_channel_definitions, host_id)
        item = next((entry for entry in definitions if entry["id"] == item_id), None)
        if item is None:
            raise HTTPException(404)
        error_item = next((entry for entry in definitions
                           if entry["id"] == item.get("error_rate_id")), None)
        if error_item is None:
            result = await numeric_history(item, period)
        else:
            now = int(time.time())
            result, error_history = await asyncio.gather(
                numeric_history(item, period, now), numeric_history(error_item, period, now))
            result["secondary"] = {"label": "Ошибки/с", "units": "ош/с",
                                   "points": error_history["points"]}
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.get("/api/devices/{category}/{host_id}/modem-overview/history")
async def modem_overview_history(request: Request, category: str, host_id: str,
                                 period: str = "1h"):
    require_user(request, api=True)
    if category != "Modems":
        raise HTTPException(404)
    if period not in HISTORY_PERIODS:
        raise HTTPException(422, "Неверный период графика.")
    try:
        rows = await asyncio.to_thread(host_rows, category)
        if not any(row["id"] == host_id for row in rows):
            raise HTTPException(404)
        definitions, loss_item = await asyncio.gather(
            asyncio.to_thread(modem_channel_definitions, host_id),
            asyncio.to_thread(ping_loss_definition, host_id))
        mode, selected, missing = modem_overview_definitions(definitions, loss_item)
        now = int(time.time())
        histories = await asyncio.gather(
            *(numeric_history(entry["item"], period, now) for entry in selected),
            return_exceptions=True)
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    series = []
    for entry, history in zip(selected, histories):
        if isinstance(history, Exception):
            missing.append(entry["label"])
            continue
        series.append({"key": entry["key"], "label": entry["label"],
                       "units": ("ош/с" if entry["key"] == "error_rate"
                                 else entry["item"].get("units") or ""),
                       "points": history["points"],
                       "aggregation": history.get("aggregation")})
    if selected and not series:
        return JSONResponse({"error": "История Zabbix недоступна."}, status_code=503)
    return JSONResponse({"mode": mode, "period": period,
                         "from": now - HISTORY_PERIODS[period], "to": now,
                         "series": series, "missing": missing},
                        headers={"Cache-Control": "no-store"})


@router.get("/api/devices/{category}/{host_id}/modem-restarts/{item_id}/history")
async def modem_restarts_history(request: Request, category: str, host_id: str,
                                 item_id: str, period: str = "1h"):
    require_user(request, api=True)
    if category != "Modems":
        raise HTTPException(404)
    if period not in HISTORY_PERIODS:
        raise HTTPException(422, "Неверный период графика.")
    try:
        rows = await asyncio.to_thread(host_rows, category)
        if not any(row["id"] == host_id for row in rows):
            raise HTTPException(404)
        item = await asyncio.to_thread(modem_restarts_item, host_id)
        if item is None or item["id"] != item_id:
            raise HTTPException(404)
        result = await numeric_history(item, period)
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.get("/api/devices/{category}/{host_id}/ping-loss/history")
async def ping_loss_history(request: Request, category: str, host_id: str,
                            period: str = "1h"):
    require_user(request, api=True)
    category_filter(category)
    if period not in HISTORY_PERIODS:
        raise HTTPException(422, "Неверный период графика.")
    try:
        rows = await asyncio.to_thread(host_rows, category)
        if not any(row["id"] == host_id for row in rows):
            raise HTTPException(404)
        item = await asyncio.to_thread(ping_loss_definition, host_id)
        if item is None:
            return JSONResponse({"error": "В Zabbix нет включённого item icmppingloss для этого устройства."},
                                status_code=404)
        result = await numeric_history(item, period)
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.get("/api/devices/{category}/{host_id}/optical-power/{item_id}/history")
async def optical_power_history(request: Request, category: str, host_id: str,
                                item_id: str, period: str = "1h"):
    require_user(request, api=True)
    if category != "TV_Amplifires":
        raise HTTPException(404)
    if period not in HISTORY_PERIODS:
        raise HTTPException(422, "Неверный период графика.")
    try:
        rows = await asyncio.to_thread(host_rows, category)
        if not any(row["id"] == host_id for row in rows):
            raise HTTPException(404)
        definitions = await asyncio.to_thread(optical_power_definitions, host_id)
        item = next((entry for entry in definitions if entry["id"] == item_id), None)
        if item is None:
            raise HTTPException(404)
        result = await numeric_history(item, period)
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})
