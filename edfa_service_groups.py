"""Store traced service addresses and add matching TV amplifiers to Zabbix groups."""
import hashlib
import json
import re
from collections import defaultdict
from contextlib import closing
from threading import RLock

from app_storage import connect, logged_operation, setting
from zabbix_service import category_filter, normalize_device_search, zabbix_call

SETTING_KEY = "edfa_service_addresses"
VIA_PON = " (via_pon)"
GROUP_PREFIX = "Tallinn/amplifiers/"
MAX_UPLOAD_BYTES = 256 * 1024
GROUP_NAME = re.compile(r"EDFA_[a-z0-9]+(?:_[a-z0-9]+)*", re.I | re.ASCII)
TALLINN_VLAN_GROUP = re.compile(r"Tallinn/[^/]*\b(?:vlan|vl?)\d+[^/]*-amplifyers", re.I)
MAARDU_LOO_VLAN_GROUP = "Maardu/vlan75-maardu-loo-amplifyers"
REMOTE_LOCALITY = re.compile(r"^(maardu|loo) ")
BUILDING = re.compile(r"^(?:tallinn\s+)?([a-z][a-z ]*?)\s*(\d+[a-z]?(?:/\d+[a-z]?)?)(?=$|[\s:,(])")
_catalog_lock = RLock()


def building_key(value, exact=False):
    if exact:
        value = value.removesuffix(VIA_PON)
    normalized = normalize_device_search(value.replace(".", " "))
    match = BUILDING.match(normalized)
    if not match or (exact and match.end() != len(normalized)):
        return None
    street, number = match.groups()
    street = re.sub(r"\s+(?:tee|pst|tn|puiestee|tanav)$", "", street.strip())
    return street, number


def host_buildings(name, technical_name):
    keys = {key for value in (name, technical_name)
            for part in re.split(r"\s+/\s+|(?<=_)/(?=_)", value)
            if (key := building_key(part))}
    locality = REMOTE_LOCALITY.match(normalize_device_search(name))
    if locality:
        return {key for key in keys if key[0].startswith(locality[0])}
    return {key for key in keys if not REMOTE_LOCALITY.match(key[0])}


def is_tallinn_amplifier(name, groups):
    normalized = normalize_device_search(name)
    return not REMOTE_LOCALITY.match(normalized) and not re.search(r"\bedfa(?:\b|\d)", normalized) and (
        normalized.startswith("tallinn ") or any(group.startswith("Tallinn/") for group in groups))


def is_edfa_amplifier(name, groups):
    normalized = normalize_device_search(name)
    if re.search(r"\bedfa(?:\b|\d)", normalized):
        return False
    return bool(REMOTE_LOCALITY.match(normalized)) or is_tallinn_amplifier(name, groups)


def _is_amplifier_vlan_group(name):
    return bool(TALLINN_VLAN_GROUP.fullmatch(name)) or name.casefold() == MAARDU_LOO_VLAN_GROUP.casefold()


def _is_edfa_group(name):
    prefix, _, suffix = name.rpartition("/")
    return prefix.casefold() + "/" == GROUP_PREFIX.casefold() and bool(GROUP_NAME.fullmatch(suffix))


def amplifier_edfa_names(groups):
    return sorted({name.rsplit("/", 1)[-1] for name in groups if _is_edfa_group(name)}, key=str.casefold)


def topology_group_name(node):
    site = re.sub(r"[^a-z0-9]+", "_", normalize_device_search(node["site"])).strip("_")
    number = node.get("number")
    return f"{GROUP_PREFIX}EDFA_{site}" + (f"_{number}" if number is not None else "")


def parse_map(raw):
    try:
        data = json.loads(raw)
    except (ValueError, RecursionError) as exc:
        raise ValueError("Файл должен содержать корректный JSON в UTF-8.") from exc
    if not isinstance(data, dict) or type(data.get("version")) is not int or data["version"] != 1:
        raise ValueError("Нужен JSON-каталог адресов EDFA версии 1.")
    branches = data.get("branches")
    if not isinstance(branches, list) or not branches:
        raise ValueError("Укажите хотя бы одну ветку EDFA в branches.")
    names = set()
    for branch in branches:
        name = branch.get("group") if isinstance(branch, dict) else None
        if not isinstance(name, str) or len(name) > 80 or not GROUP_NAME.fullmatch(name):
            raise ValueError("Имя подгруппы должно начинаться с EDFA_ и содержать только буквы, цифры и _.")
        if name.casefold() in names:
            raise ValueError(f"Подгруппа {name} указана дважды.")
        names.add(name.casefold())
        addresses = branch.get("addresses")
        if not isinstance(addresses, list) or not addresses or any(
            not isinstance(address, str) or len(address) > 120 or not building_key(address, exact=True)
            for address in addresses
        ):
            raise ValueError(f"Укажите для {name} адреса в формате «Улица 12A» или «Улица 12/1».")
        if len({building_key(address, exact=True) for address in addresses}) != len(addresses):
            raise ValueError(f"В {name} повторяются адреса.")
        aliases = branch.get("aliases", {})
        if not isinstance(aliases, dict) or not aliases.keys() <= set(addresses) or any(
            not isinstance(values, list) or not values or any(
                not isinstance(value, str) or len(value) > 120 or not building_key(value, exact=True)
                for value in values
            ) for values in aliases.values()
        ):
            raise ValueError(f"Некорректные варианты написания адресов в {name}.")
    return data


def map_revision(data):
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


def save_map(data, expected_revision=None):
    with _catalog_lock, closing(connect()) as con, con:
        if expected_revision is not None and expected_revision != map_revision(load_map()):
            raise ValueError("Каталог уже изменился. Откройте актуальный JSON и перенесите в него свои правки.")
        con.execute("INSERT INTO settings(key,value) VALUES (?,?) "
                    "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    (SETTING_KEY, json.dumps(data, ensure_ascii=False)))


def load_map():
    raw = setting(SETTING_KEY)
    return parse_map(raw) if raw else None


def _tv_amplifier_hosts(host_id=None):
    mode, ids = category_filter("TV_Amplifires")
    if not ids:
        raise RuntimeError("Задайте фильтр категории TV_Amplifires в настройках.")
    return zabbix_call("host.get", {
        "output": ["hostid", "host", "name"],
        "selectHostGroups": ["groupid", "name"],
        **({"hostids": [host_id]} if host_id is not None else {}),
        "groupids" if mode == "group" else "templateids": ids,
    }, timeout=20)


def _tallinn_hosts(host_id=None):
    return [host for host in _tv_amplifier_hosts(host_id) if is_tallinn_amplifier(
        host["name"], [group["name"] for group in host["hostgroups"]])]


def _edfa_hosts(host_id=None):
    return [host for host in _tv_amplifier_hosts(host_id) if is_edfa_amplifier(
        host["name"], [group["name"] for group in host["hostgroups"]])]


def _edfa_groups():
    return [group for group in zabbix_call("hostgroup.get", {
        "output": ["groupid", "name"], "search": {"name": GROUP_PREFIX}, "startSearch": True,
    }) if _is_edfa_group(group["name"])]


def _group_ids():
    return {group["name"].casefold(): str(group["groupid"]) for group in _edfa_groups()}


def _addresses(data):
    for branch in data["branches"]:
        for address in branch["addresses"]:
            spellings = (address, *branch.get("aliases", {}).get(address, []))
            yield branch, address, spellings, {building_key(value, exact=True) for value in spellings}


def via_pon_addresses(group, catalogue):
    data = load_map()
    if not data:
        return []
    branch = next((branch for branch in data["branches"]
                   if (GROUP_PREFIX + branch["group"]).casefold() == group.casefold()), None)
    if not branch:
        return []
    marked = [(address.removesuffix(VIA_PON), keys)
              for _, address, _, keys in _addresses({"branches": [branch]})
              if address.endswith(VIA_PON)]
    if not marked:
        return []
    active = set()
    for row in catalogue:
        active.update(host_buildings(row["name"].replace("#", ""), row.get("technical_name") or ""))
    return [address for address, keys in marked if keys.isdisjoint(active)]


def make_plan(data, hosts, groups):
    address_index = defaultdict(set)
    matches = {branch["group"]: {} for branch in data["branches"]}
    vlan_memberships = defaultdict(dict)
    for branch, address, _, keys in _addresses(data):
        name = branch["group"]
        matches[name][address] = []
        for key in keys:
            address_index[key].add((name, address))

    conflicts = []
    for host in sorted(hosts, key=lambda row: (row["name"].casefold(), row["hostid"])):
        keys = host_buildings(host["name"], host["host"])
        targets = {target for key in keys for target in address_index.get(key, ())}
        if not targets:
            continue
        names = {name for name, _ in targets}
        current = {group["name"].casefold() for group in host["hostgroups"]}
        existing_edfa = {name for name in current if name.startswith((GROUP_PREFIX + "EDFA_").casefold())}
        if len(names) != 1 or existing_edfa - {(GROUP_PREFIX + name).casefold() for name in names}:
            conflicts.append({"host": host["name"], "groups": sorted(names)})
            continue
        for name, address in sorted(targets):
            matches[name][address].append({
                "id": str(host["hostid"]), "name": host["name"],
                "assigned": (GROUP_PREFIX + name).casefold() in current,
            })
        vlan_ids = sorted(str(group["groupid"]) for group in host["hostgroups"]
                          if _is_amplifier_vlan_group(group["name"]))
        if vlan_ids:
            vlan_memberships[next(iter(names))][str(host["hostid"])] = vlan_ids

    branches = []
    for branch in data["branches"]:
        name = branch["group"]
        path = GROUP_PREFIX + name
        addresses = matches[name]
        branches.append({"group": path, "create": path.casefold() not in groups,
                         "add": sorted({host["id"] for rows in addresses.values()
                                        for host in rows if not host["assigned"]}),
                         "addresses": addresses, "remove_vlan": vlan_memberships[name]})
    plan = {"branches": branches, "conflicts": conflicts}
    plan["digest"] = hashlib.sha256(json.dumps(plan, sort_keys=True).encode()).hexdigest()
    return plan


def build_plan(data):
    return make_plan(data, _edfa_hosts(), _group_ids())


def sync_saved_map(digest):
    with _catalog_lock:
        data = load_map()
        if not data:
            raise ValueError("Сначала загрузите JSON с адресами EDFA.")
        plan = build_plan(data)
        result = apply_plan(plan) if digest == plan["digest"] else None
        return data, plan, result


def apply_plan(plan):
    ids = _group_ids()
    created = added = 0
    pending_vlan = {}
    try:
        for branch in plan["branches"]:
            name = branch["group"]
            key = name.casefold()
            if key not in ids:
                try:
                    result = zabbix_call("hostgroup.create", {"name": name})
                    ids[key] = str(result["groupids"][0])
                    created += 1
                except RuntimeError:
                    ids = _group_ids()
                    if key not in ids:
                        raise
            if branch["add"]:
                zabbix_call("hostgroup.massadd", {
                    "groups": [{"groupid": ids[key]}],
                    "hosts": [{"hostid": hostid} for hostid in branch["add"]],
                }, timeout=20)
                added += len(branch["add"])
            pending_vlan.update({host_id: (ids[key], vlan_ids)
                                 for host_id, vlan_ids in branch.get("remove_vlan", {}).items()})
        if pending_vlan:
            hosts = zabbix_call("host.get", {
                "hostids": sorted(pending_vlan), "output": ["hostid"],
                "selectHostGroups": ["groupid"],
            }, timeout=20)
            memberships = {str(host["hostid"]): {str(group["groupid"]) for group in host["hostgroups"]}
                           for host in hosts}
            removals = defaultdict(list)
            for host_id, (target_id, vlan_ids) in pending_vlan.items():
                current = memberships.get(host_id, set())
                if target_id not in current:
                    raise RuntimeError(f"Не удалось подтвердить членство хоста {host_id} в группе EDFA.")
                for vlan_id in current.intersection(vlan_ids):
                    removals[vlan_id].append(host_id)
            for vlan_id, host_ids in sorted(removals.items()):
                zabbix_call("hostgroup.massremove", {
                    "groupids": [vlan_id], "hostids": sorted(host_ids),
                }, timeout=20)
    except RuntimeError as exc:
        raise RuntimeError(f"Создано групп: {created}. Добавлено хостов: {added}. {exc}") from exc
    return created, added


def _selected_host(hosts, host_id):
    host = next((row for row in hosts if str(row["hostid"]) == host_id), None)
    if host is None:
        raise LookupError("Усилитель не найден в категории TV_Amplifires.")
    return host


def _address_choices(host, data):
    remaining = host_buildings(host["name"], host["host"])
    choices = set()
    for _, address, _, keys in _addresses(data):
        if remaining & keys:
            choices.add(address)
            remaining -= keys
    return sorted(choices | {f"{street.title().replace(' Mnt', ' mnt')} {number.upper()}"
                             for street, number in remaining}, key=str.casefold)


def assignment_options(host_id):
    host = _selected_host(_edfa_hosts(host_id), host_id)
    data = load_map() or {"branches": []}
    return {
        "host": host["name"], "addresses": _address_choices(host, data),
        "groups": sorted(_edfa_groups(), key=lambda group: group["name"].casefold()),
        "current": [group["name"] for group in host["hostgroups"] if _is_edfa_group(group["name"])],
    }


def _move_catalog_address(data, address, group_name):
    keys = {building_key(address, exact=True)}
    moved = []
    records = list(_addresses(data))
    while True:
        found = [record for record in records if record[3] & keys]
        if not found:
            break
        for record in found:
            keys.update(record[3])
            records.remove(record)
        moved.extend(found)

    aliases = sorted({value for _, _, spellings, _ in moved for value in spellings
                      if building_key(value, exact=True) != building_key(address, exact=True)})
    for branch, old_address, _, _ in moved:
        branch["addresses"].remove(old_address)
        branch.get("aliases", {}).pop(old_address, None)
    destination = next((branch for branch in data["branches"]
                        if branch["group"].casefold() == group_name.casefold()), None)
    if destination is None:
        destination = {"group": group_name, "addresses": []}
        data["branches"].append(destination)
    destination["addresses"].append(address)
    destination["addresses"].sort(key=str.casefold)
    if aliases:
        destination.setdefault("aliases", {})[address] = aliases
    data["branches"] = [branch for branch in data["branches"] if branch["addresses"]]
    return keys


def bulk_assignment_options(host_ids):
    hosts = {str(host["hostid"]): host for host in _edfa_hosts()}
    data = load_map() or {"branches": []}
    if any(host_id not in hosts for host_id in host_ids):
        raise LookupError("Один из выбранных TV-усилителей не найден.")
    return {
        "devices": [{"id": host_id, "name": hosts[host_id]["name"],
                     "addresses": _address_choices(hosts[host_id], data)} for host_id in host_ids],
        "groups": sorted(_edfa_groups(), key=lambda group: group["name"].casefold()),
    }


def assign_addresses(user, addresses, group_id):
    with _catalog_lock:
        hosts = _edfa_hosts()
        hosts_by_id = {str(host["hostid"]): host for host in hosts}
        if not addresses:
            raise ValueError("Выберите хотя бы один TV-усилитель.")
        if any(host_id not in hosts_by_id for host_id in addresses):
            raise LookupError("Один из выбранных TV-усилителей не найден.")
        groups = _edfa_groups()
        destination = next((group for group in groups if str(group["groupid"]) == group_id), None)
        if destination is None:
            raise ValueError("Выберите существующую подгруппу EDFA.")
        data = load_map() or {"version": 1, "branches": []}
        for host_id, address in addresses.items():
            host = hosts_by_id[host_id]
            if address not in _address_choices(host, data):
                raise ValueError(f"Выберите адрес усилителя «{host['name']}».")
        group_name = destination["name"][len(GROUP_PREFIX):]
        keys = set()
        for address in addresses.values():
            if building_key(address, exact=True) not in keys:
                keys.update(_move_catalog_address(data, address, group_name))
        other_keys = {key for branch, _, _, spellings in _addresses(data)
                      if branch["group"].casefold() != group_name.casefold() for key in spellings}
        additions = []
        removals = defaultdict(list)
        changes = []
        for row in hosts:
            row_keys = host_buildings(row["name"], row["host"])
            if not row_keys & keys:
                continue
            if row_keys & other_keys:
                raise ValueError(f"У хоста «{row['name']}» есть другой адрес, закреплённый за другой EDFA.")
            host_key = str(row["hostid"])
            previous = amplifier_edfa_names(group["name"] for group in row["hostgroups"])
            change = f"{row['name']} (ID {host_key}) · {', '.join(previous) or '—'} → {group_name}"
            current = {str(group["groupid"]) for group in row["hostgroups"] if _is_edfa_group(group["name"])}
            if group_id not in current:
                additions.append({"hostid": host_key})
            for old_id in current - {group_id}:
                removals[old_id].append(host_key)
            for group in row["hostgroups"]:
                if _is_amplifier_vlan_group(group["name"]):
                    removals[str(group["groupid"])].append(host_key)
                    change += f" · выход из {group['name']}"
            changes.append(change)
        details = ", ".join(dict.fromkeys(addresses.values())) + "\n" + "\n".join(changes)
        with logged_operation(user, "edfa", details):
            if additions:
                zabbix_call("hostgroup.massadd", {"groups": [{"groupid": group_id}], "hosts": additions}, timeout=20)
            for old_id, members in removals.items():
                zabbix_call("hostgroup.massremove", {"groupids": [old_id], "hostids": members}, timeout=20)
            save_map(data)
        return len(changes)
