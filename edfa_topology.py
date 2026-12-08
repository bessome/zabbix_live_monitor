"""Match the logical Tallinn topology to hosts in the EDFA catalogue."""
import json
import re
from collections import Counter
from contextlib import closing

from app_config import ROOT
from app_storage import connect
from zabbix_service import normalize_device_search

LAYOUT_KEY = "edfa_topology_layout"
ROUTES_KEY = "edfa_topology_edge_routes"
PORTS_KEY = "edfa_topology_ports"
EDGE_STYLES_KEY = "edfa_topology_edge_styles"
DEFAULT_LAYOUT_PATH = ROOT / "edfa-tallinn-layout.json"
LAYOUT_COORDINATE_LIMIT = 12000
ROUTE_POINT_LIMIT = 24


def load_topology():
    return json.loads((ROOT / "edfa-tallinn.json").read_text(encoding="utf-8-sig"))


def load_layout(topology):
    node_ids = {node["id"] for node in topology["nodes"]}
    edge_ids = {edge["id"] for edge in topology["edges"]}
    with closing(connect()) as con:
        rows = con.execute("SELECT key,value FROM settings WHERE key IN (?,?,?,?)",
                           (LAYOUT_KEY, ROUTES_KEY, PORTS_KEY, EDGE_STYLES_KEY))
        stored = {row["key"]: json.loads(row["value"]) for row in rows}
    if not stored and DEFAULT_LAYOUT_PATH.is_file():
        snapshot = json.loads(DEFAULT_LAYOUT_PATH.read_text(encoding="utf-8-sig"))
        stored = {LAYOUT_KEY: snapshot["layout"], ROUTES_KEY: snapshot["edge_routes"],
                  PORTS_KEY: snapshot["ports"], EDGE_STYLES_KEY: snapshot["edge_styles"]}
    ports = stored.get(PORTS_KEY, {"rotations": {}, "outputs": {}})
    if isinstance(ports, dict) and isinstance(ports.get("outputs"), dict):
        ports = {**ports, "outputs": {key: value for key, value in ports["outputs"].items()
                                     if key in edge_ids}}
    try:
        validate_ports(ports, topology)
    except ValueError:
        ports = {"rotations": {}, "outputs": {}}
    return (
        {key: value for key, value in stored.get(LAYOUT_KEY, {}).items() if key in node_ids},
        {key: value for key, value in stored.get(ROUTES_KEY, {}).items() if key in edge_ids},
        ports,
        {key: value for key, value in stored.get(EDGE_STYLES_KEY, {}).items() if key in edge_ids},
    )


def valid_point(point):
    return (isinstance(point, dict) and point.keys() == {"x", "y"}
            and all(type(value) is int and 0 <= value <= LAYOUT_COORDINATE_LIMIT
                    for value in point.values()))


def validate_ports(ports, topology):
    if (not isinstance(ports, dict) or not {"rotations", "outputs"} <= ports.keys()
            or not ports.keys() <= {"rotations", "outputs", "mirrors"}):
        raise ValueError("Некорректный формат портов.")
    rotations, outputs = ports["rotations"], ports["outputs"]
    if not isinstance(rotations, dict) or not isinstance(outputs, dict):
        raise ValueError("Некорректный формат портов.")
    mirrors = ports.get("mirrors", {})
    mirrorable = {node["id"] for node in topology["nodes"] if node["type"] in ("optical_tap", "tv_switch")}
    if not isinstance(mirrors, dict) or not mirrors.keys() <= mirrorable or any(
        type(axes) is not int or axes not in (1, 2, 3) for axes in mirrors.values()
    ):
        raise ValueError("Некорректное отражение узла.")
    passive = {node["id"]: node for node in topology["nodes"]
               if node["type"] in ("optical_splitter", "optical_tap")}
    if not rotations.keys() <= passive.keys() or any(
        type(angle) is not int or angle not in (0, 90, 180, 270) for angle in rotations.values()
    ):
        raise ValueError("Некорректный поворот узла.")
    edges = [edge for edge in topology["edges"] if edge["source"] in passive]
    if not outputs.keys() <= {edge["id"] for edge in edges}:
        raise ValueError("Порт можно изменить только у выхода сплиттера или TAP.")
    used = set()
    for edge in edges:
        node = passive[edge["source"]]
        if node["type"] == "optical_tap":
            count, default = 2, int(edge.get("source_branch") in ("upper", "lower"))
        else:
            count = len(node["outputs"])
            default = node["outputs"].index(edge["target"])
        port = outputs.get(edge["id"], default)
        if type(port) is not int or not 0 <= port < count or (node["id"], port) in used:
            raise ValueError("Выход за пределами узла или уже занят другой связью.")
        used.add((node["id"], port))


def save_layout(positions, edge_routes, ports, edge_styles, topology):
    node_ids = {node["id"] for node in topology["nodes"]}
    edge_ids = {edge["id"] for edge in topology["edges"]}
    if not isinstance(positions, dict) or not positions.keys() <= node_ids:
        raise ValueError("Расположение содержит неизвестные узлы.")
    if not all(map(valid_point, positions.values())):
        raise ValueError("Некорректные координаты узла.")
    settings = [(LAYOUT_KEY, json.dumps(positions))]
    if edge_routes is not None:
        if not isinstance(edge_routes, dict) or not edge_routes.keys() <= edge_ids:
            raise ValueError("Маршруты содержат неизвестные связи.")
        if any(not isinstance(points, list) or not 1 <= len(points) <= ROUTE_POINT_LIMIT
               or not all(map(valid_point, points)) for points in edge_routes.values()):
            raise ValueError("Некорректные точки маршрута.")
        settings.append((ROUTES_KEY, json.dumps(edge_routes)))
    if ports is not None:
        validate_ports(ports, topology)
        settings.append((PORTS_KEY, json.dumps(ports)))
    if edge_styles is not None:
        if (not isinstance(edge_styles, dict) or not edge_styles.keys() <= edge_ids
                or any(style not in ("straight", "curved") for style in edge_styles.values())):
            raise ValueError("Некорректная форма линии.")
        settings.append((EDGE_STYLES_KEY, json.dumps(edge_styles)))
    with closing(connect()) as con, con:
        con.executemany("INSERT INTO settings(key,value) VALUES (?,?) "
                        "ON CONFLICT(key) DO UPDATE SET value=excluded.value", settings)


def match_devices(nodes, devices):
    """Use a host ID when supplied, otherwise require an unambiguous name match."""
    devices_by_id = {str(device["id"]): device for device in devices}
    edfas = [node for node in nodes if node["type"] == "edfa"]
    explicit = Counter(str(node["zabbix_host_id"]) for node in edfas
                       if node.get("zabbix_host_id"))
    candidates = {}
    for node in edfas:
        if node.get("zabbix_host_id"):
            host_id = str(node["zabbix_host_id"])
            candidates[node["id"]] = ([host_id] if explicit[host_id] == 1
                                      and host_id in devices_by_id else [])
            continue
        sites = [node["site"], *node.get("zabbix_site_aliases", [])]
        alternatives = [r"\s*".join(map(re.escape, normalize_device_search(site).split()))
                        for site in sites]
        site_pattern = r"\b(?:" + "|".join(alternatives) + r")\b"
        number = node.get("number")
        number_pattern = rf"\bedfa\s*[№#]?\s*{number}\b"
        local_number_pattern = rf"{site_pattern}\s*[№#]\s*{number}\b"
        node_key = normalize_device_search(node["id"])
        hits = []
        for host_id, device in devices_by_id.items():
            if host_id in explicit:
                continue
            names = [normalize_device_search(device.get(field) or "")
                     for field in ("name", "technical_name", "address")]
            if node_key in names or (
                any(re.search(site_pattern, name) for name in names)
                and (number is None or any(re.search(number_pattern, name)
                                           or re.search(local_number_pattern, name)
                                           for name in names))
            ):
                hits.append(host_id)
        candidates[node["id"]] = hits
    counts = Counter(host_id for hits in candidates.values() for host_id in hits)
    return {node_id: devices_by_id[hits[0]] for node_id, hits in candidates.items()
            if len(hits) == 1 and counts[hits[0]] == 1}
