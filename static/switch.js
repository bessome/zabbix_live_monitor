(() => {
  const root = document.getElementById("switch-monitor");
  if (!root) return;
  const list = document.getElementById("switch-ports");
  const state = document.getElementById("switch-state");
  const dialog = document.getElementById("switch-cable-dialog");
  const dialogTitle = document.getElementById("switch-cable-title");
  const dialogPort = document.getElementById("switch-cable-port");
  const dialogStatus = document.getElementById("switch-cable-status");
  const trafficDown = document.getElementById("switch-traffic-down");
  const trafficUp = document.getElementById("switch-traffic-up");
  const pvid = document.getElementById("switch-port-pvid");
  const macs = document.getElementById("switch-port-macs");
  const results = document.getElementById("switch-cable-results");
  const pairs = document.getElementById("switch-cable-pairs");
  const start = document.getElementById("switch-cable-start");
  const csrf = document.getElementById("switch-cable-csrf");
  const url = "/api/devices/" + encodeURIComponent(root.dataset.category)
    + "/" + encodeURIComponent(root.dataset.hostId) + "/switch-ports";
  const displayTime = new Intl.DateTimeFormat("en-GB", {
    timeZone: document.documentElement.dataset.timezone,
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
  });
  let inFlight = false;
  let selectedPort = null;
  let testInFlight = false;
  let cableCountdownTimer = null;
  let trafficTimer = null;
  let trafficController = null;
  let detailsTimer = null;
  let detailsController = null;

  function renderMacs(data) {
    macs.replaceChildren();
    if (data.macs == null) { macs.textContent = "n/a"; return; }
    if (!data.macs.length) { macs.textContent = "Не найдены"; return; }
    const details = new Map((data.mac_details || []).map(item => [item.mac, item]));
    for (const address of data.macs.slice(0, 5)) {
      const entry = document.createElement("div");
      entry.className = "switch-mac-entry";
      const label = document.createElement("strong");
      label.textContent = address;
      entry.appendChild(label);
      const info = details.get(address);
      const vendor = document.createElement("small");
      vendor.textContent = info?.vendor || ({local: "Локально назначенный MAC",
        multicast: "Групповой MAC", unavailable: "База производителей недоступна"}[info?.kind]
        || "Производитель неизвестен");
      entry.appendChild(vendor);
      if (info?.first_seen) {
        const firstSeen = document.createElement("small");
        firstSeen.textContent = "Префикс известен с " + info.first_seen;
        firstSeen.title = "Самая ранняя запись в архивах; дата выпуска устройства неизвестна";
        entry.appendChild(firstSeen);
      }
      macs.appendChild(entry);
    }
    if (data.more_macs) {
      const more = document.createElement("div");
      more.textContent = "…";
      macs.appendChild(more);
    }
    if (data.macs_truncated) {
      const truncated = document.createElement("small");
      truncated.textContent = "Список неполный";
      macs.appendChild(truncated);
    }
  }

  async function refreshDetails() {
    if (!dialog.open || !selectedPort || detailsController) return;
    const port = selectedPort;
    const controller = new AbortController();
    detailsController = controller;
    try {
      const response = await fetch(url + "/" + encodeURIComponent(port.index)
        + "/details", {credentials: "same-origin", cache: "no-store", signal: controller.signal});
      if (response.status === 401) { location.href = "/login"; return; }
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || data.detail || "Данные порта недоступны");
      if (dialog.open && selectedPort === port) {
        pvid.textContent = data.pvid ?? "n/a";
        pvid.title = data.pvid_error || "";
        renderMacs(data);
        macs.title = data.mac_error || "";
      }
    } catch (error) {
      if (error.name !== "AbortError" && dialog.open && selectedPort === port) {
        pvid.textContent = "n/a";
        macs.textContent = "n/a";
        pvid.title = macs.title = error.message;
      }
    } finally {
      if (detailsController === controller) detailsController = null;
      if (dialog.open && selectedPort === port) {
        detailsTimer = setTimeout(refreshDetails, 15000);
      }
    }
  }

  function stopCableCountdown() {
    clearInterval(cableCountdownTimer);
    cableCountdownTimer = null;
  }

  function formatTraffic(bps) {
    if (bps == null || !Number.isFinite(bps)) return "n/a";
    const units = bps >= 1e9 ? [1e9, "Гбит/с"]
      : bps >= 1e6 ? [1e6, "Мбит/с"]
      : bps >= 1e3 ? [1e3, "Кбит/с"] : [1, "бит/с"];
    return new Intl.NumberFormat("ru-RU", {maximumFractionDigits: 1})
      .format(bps / units[0]) + " " + units[1];
  }

  async function refreshTraffic() {
    if (!dialog.open || !selectedPort || trafficController) return;
    const port = selectedPort;
    const controller = new AbortController();
    const started = performance.now();
    trafficController = controller;
    try {
      const response = await fetch(url + "/" + encodeURIComponent(port.index)
        + "/traffic", {credentials: "same-origin", cache: "no-store",
          signal: controller.signal});
      if (response.status === 401) {
        location.href = "/login";
        return;
      }
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "SNMP недоступен");
      if (dialog.open && selectedPort === port) {
        trafficDown.textContent = formatTraffic(data.down_bps);
        trafficUp.textContent = formatTraffic(data.up_bps);
        trafficDown.parentElement.title = data.error || "Из коммутатора в устройство";
        trafficUp.parentElement.title = data.error || "Из устройства в коммутатор";
      }
    } catch (error) {
      if (error.name !== "AbortError" && dialog.open && selectedPort === port) {
        trafficDown.textContent = "n/a";
        trafficUp.textContent = "n/a";
        trafficDown.parentElement.title = error.message;
        trafficUp.parentElement.title = error.message;
      }
    } finally {
      if (trafficController === controller) trafficController = null;
      if (dialog.open && selectedPort === port) {
        trafficTimer = setTimeout(refreshTraffic,
          Math.max(0, 5000 - (performance.now() - started)));
      }
    }
  }

  function render(ports) {
    const fragment = document.createDocumentFragment();
    for (const port of ports) {
      const tile = document.createElement("button");
      tile.type = "button";
      const label = document.createElement("strong");
      const status = port.state === "down" ? "нет линка"
        : port.speed_mbps == null ? "скорость неизвестна"
        : port.speed_mbps >= 1000 ? (port.speed_mbps / 1000) + " Гбит/с"
        : port.speed_mbps + " Мбит/с";
      tile.className = "switch-port " + port.state;
      tile.title = port.name + " · " + status + " · нагрузка и тест кабеля";
      tile.setAttribute("aria-label", tile.title);
      tile.dataset.index = String(port.index);
      tile.dataset.name = port.name;
      label.textContent = port.label;
      tile.append(label);
      fragment.appendChild(tile);
    }
    list.replaceChildren(fragment);
  }

  list.addEventListener("click", event => {
    const tile = event.target.closest(".switch-port");
    if (!tile || !list.contains(tile) || testInFlight) return;
    selectedPort = {index: tile.dataset.index, name: tile.dataset.name};
    dialogTitle.textContent = "Порт · " + selectedPort.name;
    dialogPort.textContent = "Порт " + selectedPort.name;
    dialogStatus.textContent = "";
    pairs.replaceChildren();
    results.hidden = true;
    trafficDown.textContent = "n/a";
    trafficUp.textContent = "n/a";
    pvid.textContent = macs.textContent = "Загрузка…";
    pvid.title = macs.title = "";
    dialog.showModal();
    clearTimeout(detailsTimer);
    refreshDetails();
    clearTimeout(trafficTimer);
    refreshTraffic();
  });

  document.getElementById("switch-cable-close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    stopCableCountdown();
    clearTimeout(trafficTimer);
    trafficTimer = null;
    clearTimeout(detailsTimer);
    detailsTimer = null;
    if (detailsController) {
      detailsController.abort();
      detailsController = null;
    }
    if (trafficController) {
      trafficController.abort();
      trafficController = null;
    }
    selectedPort = null;
  });
  if (start) start.addEventListener("click", async () => {
    if (!selectedPort || testInFlight) return;
    const port = selectedPort;
    testInFlight = true;
    start.disabled = true;
    results.hidden = true;
    pairs.replaceChildren();
    const countdownUntil = performance.now() + 5000;
    const updateCountdown = () => {
      const seconds = Math.max(0, Math.ceil((countdownUntil - performance.now()) / 1000));
      dialogStatus.textContent = seconds
        ? "Тест идёт… ~" + seconds + " с"
        : "Тест идёт… ожидаем результат";
    };
    updateCountdown();
    stopCableCountdown();
    cableCountdownTimer = setInterval(updateCountdown, 250);
    try {
      const body = new FormData();
      body.append("csrf_token", csrf.value);
      const response = await fetch(url + "/" + encodeURIComponent(port.index)
        + "/cable-test", {method: "POST", credentials: "same-origin", body});
      if (response.status === 401) {
        location.href = "/login";
        return;
      }
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || data.detail || "Тест не выполнен");
      const fragment = document.createDocumentFragment();
      // Local MDI pairs, with conductor colors for T568B termination.
      const pairColors = {
        "Pair-A": ["orange", "Оранжевая", "1–2"],
        "Pair-B": ["green", "Зелёная", "3–6"],
        "Pair-C": ["blue", "Синяя", "4–5"],
        "Pair-D": ["brown", "Коричневая", "7–8"]
      };
      for (const pair of data.pairs) {
        const row = document.createElement("tr");
        const name = document.createElement("td");
        name.textContent = pair.pair;
        const color = pairColors[pair.pair];
        if (color) {
          const label = document.createElement("span");
          label.className = "switch-cable-pair-color switch-cable-pair-" + color[0];
          label.title = "T568B · контакты " + color[2];
          const wires = document.createElement("span");
          wires.className = "switch-cable-wires";
          wires.setAttribute("aria-hidden", "true");
          wires.append(document.createElement("i"), document.createElement("i"));
          label.setAttribute("role", "img");
          label.setAttribute("aria-label", color[1] + " пара");
          label.appendChild(wires);
          name.appendChild(label);
        }
        row.appendChild(name);
        for (const value of [pair.status, pair.length, pair.error]) {
          const cell = document.createElement("td");
          cell.textContent = value;
          row.appendChild(cell);
        }
        fragment.appendChild(row);
      }
      pairs.replaceChildren(fragment);
      results.hidden = false;
      dialogStatus.textContent = "Результат для порта " + data.port;
    } catch (error) {
      dialogStatus.textContent = error.message;
    } finally {
      stopCableCountdown();
      testInFlight = false;
      start.disabled = false;
    }
  });

  async function refresh() {
    if (inFlight) return;
    inFlight = true;
    try {
      const response = await fetch(url, {credentials: "same-origin", cache: "no-store"});
      if (response.status === 401) {
        location.href = "/login";
        return;
      }
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "SNMP недоступен");
      render(data.ports);
      state.textContent = data.ports.length
        ? "Обновлено " + displayTime.format(new Date(data.updated_at * 1000))
        : "Физические Ethernet-порты не найдены";
    } catch (error) {
      list.replaceChildren();
      state.textContent = error.message;
    } finally {
      inFlight = false;
    }
  }

  refresh();
  setInterval(refresh, 5000);
})();
