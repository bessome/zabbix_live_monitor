function createEdfaTopology(section, {columns, amplifierOpticalColumn, updateRowSummary, deviceLink, favoriteButton, refresh}) {
  const stage = section.querySelector("#topology-stage");
  const fullscreen = section.querySelector("#topology-fullscreen");
  const viewport = section.querySelector(".topology-viewport");
  const frame = section.querySelector(".topology-frame");
  const canvas = section.querySelector(".topology-canvas");
  const unplaced = section.querySelector("#topology-unplaced");
  const unplacedList = section.querySelector(".topology-unplaced-list");
  const title = section.querySelector("#topology-title");
  const description = section.querySelector("#topology-description");
  const selection = section.querySelector("#topology-selection");
  const selectedNode = section.querySelector("#topology-selected-node");
  const clearSelection = section.querySelector("#topology-clear-selection");
  const amplifierPanel = section.querySelector("#topology-amplifiers");
  const amplifierWorkspace = amplifierPanel.parentElement;
  const deviceList = section.parentElement;
  const amplifierTitle = amplifierPanel.querySelector("h3");
  const amplifierClose = amplifierPanel.querySelector("#topology-amplifiers-close");
  const amplifierStatus = amplifierPanel.querySelector("#topology-amplifiers-status");
  const amplifierTable = amplifierPanel.querySelector("table");
  const amplifierRows = amplifierTable.querySelector("tbody");
  const amplifierSort = amplifierPanel.querySelector("#topology-amplifiers-sort");
  const editor = section.querySelector("#topology-editor");
  const edit = section.querySelector("#topology-edit");
  const save = section.querySelector("#topology-save");
  const cancel = section.querySelector("#topology-cancel");
  const resetRoute = section.querySelector("#topology-reset-route");
  const rotate = section.querySelector("#topology-rotate");
  const mirrorButtons = [section.querySelector("#topology-mirror-horizontal"),
    section.querySelector("#topology-mirror-vertical")];
  const editStatus = section.querySelector("#topology-edit-status");
  const coordinateLimit = Number(editor?.dataset.coordinateLimit);
  const routePointLimit = Number(editor?.dataset.routePointLimit);
  const cards = new Map();
  const edgePaths = [];
  const gridStep = 5;
  const zoomStep = 0.8;
  const cardWidth = 210;
  const cardHeight = 80;
  const switchPortInset = 15;
  const columnStep = cardWidth + 170;
  const rowStep = 100;
  const padding = 20;
  const doubleClickDelay = 500;
  const splitterWidth = 45;
  const tapWidth = 50;
  const tapHeight = 40;
  canvas.style.setProperty("--topology-grid-step", gridStep + "px");
  canvas.style.setProperty("--topology-grid-major", gridStep * 5 + "px");
  let graphWidth = 0;
  let graphHeight = 0;
  let baseWidth = 0;
  let basePositions = new Map();
  let savedPositions = {};
  let draftPositions = null;
  let savedRoutes = {};
  let draftRoutes = null;
  let savedStyles = {};
  let draftStyles = null;
  let pendingEdgeClick = null;
  let lastPointClick = null;
  const emptyPorts = {rotations: {}, outputs: {}};
  const mirrorable = kind => kind === "optical_tap" || kind === "tv_switch";
  let savedPorts = emptyPorts;
  let draftPorts = null;
  let selectedEdge = null;
  let selectedComponent = null;
  let selectedPort = null;
  let routeHandles;
  let portLayer;
  let portHandles = [];
  let displayPositions = new Map();
  let drag = null;
  let pan = null;
  let saving = false;
  let scale = 1;
  let zoomMode = "auto";
  let graphKey;
  let topologyError = "";
  let selectedId = null;
  let amplifierNode = null;
  let amplifierTrigger = null;
  let amplifierRequest = null;
  let amplifierDevices = [];
  let amplifierOrder = 0;
  const isPassive = type => type === "optical_splitter" || type === "optical_tap";

  function setScale(next) {
    scale = Math.max(0.02, Math.min(1.6, next));
    frame.style.width = Math.ceil(graphWidth * scale) + "px";
    frame.style.height = Math.ceil(graphHeight * scale) + "px";
    canvas.style.transform = "scale(" + scale + ")";
  }
  function fit() {
    if (!graphWidth || !viewport.clientWidth) return;
    const availableScale = Math.min(1, viewport.clientWidth / graphWidth);
    setScale(zoomMode === "auto" ? Math.max(0.8, availableScale) * zoomStep ** 2 : availableScale);
  }

  function isFullscreen() {
    return document.fullscreenElement === stage || stage.classList.contains("topology-expanded");
  }

  function syncFullscreen() {
    const active = isFullscreen();
    if (!active) stopPan();
    fullscreen.textContent = active ? "Выйти из полноэкранного режима" : "Развернуть схему";
    if (zoomMode !== "manual") fit();
  }

  function expandToViewport(active) {
    stage.classList.toggle("topology-expanded", active);
    document.documentElement.classList.toggle("topology-fullscreen-fallback", active);
    syncFullscreen();
  }

  fullscreen.addEventListener("click", async () => {
    if (document.fullscreenElement === stage) {
      await document.exitFullscreen();
    } else if (stage.classList.contains("topology-expanded")) {
      expandToViewport(false);
    } else {
      try {
        await stage.requestFullscreen();
      } catch {
        expandToViewport(true);
      }
    }
  });
  document.addEventListener("fullscreenchange", syncFullscreen);
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && amplifierNode) {
      closeAmplifiers();
      return;
    }
    if (event.key === "Escape" && stage.classList.contains("topology-expanded")) {
      expandToViewport(false);
      fullscreen.focus({preventScroll: true});
    }
  });

  viewport.addEventListener("wheel", event => {
    if (!isFullscreen() || !graphWidth || !event.deltaY) return;
    event.preventDefault();
    if (drag || pan) return;
    const point = pointerPosition(event.clientX, event.clientY);
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1;
    const steps = Math.max(-3, Math.min(3, event.deltaY * unit / 100));
    zoomMode = "manual";
    setScale(scale * zoomStep ** steps);
    const bounds = canvas.getBoundingClientRect();
    viewport.scrollLeft += bounds.left + point.x * scale - event.clientX;
    viewport.scrollTop += bounds.top + point.y * scale - event.clientY;
  }, {passive: false});

  viewport.addEventListener("pointerdown", event => {
    if (!isFullscreen() || event.pointerType !== "mouse" || drag || pan) return;
    const interactive = event.target.closest("[data-node-id], .topology-edge-hit, [data-route-index], [data-output-port]");
    if (event.button !== 1 && (event.button !== 0 || interactive)) return;
    const bounds = viewport.getBoundingClientRect();
    if (event.clientX >= bounds.left + viewport.clientLeft + viewport.clientWidth ||
        event.clientY >= bounds.top + viewport.clientTop + viewport.clientHeight) return;
    pan = {pointerId: event.pointerId, x: event.clientX, y: event.clientY,
      left: viewport.scrollLeft, top: viewport.scrollTop};
    viewport.setPointerCapture(event.pointerId);
    viewport.classList.add("topology-panning");
    event.preventDefault();
  });
  viewport.addEventListener("pointermove", event => {
    if (pan?.pointerId !== event.pointerId) return;
    viewport.scrollLeft = pan.left + pan.x - event.clientX;
    viewport.scrollTop = pan.top + pan.y - event.clientY;
  });
  for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) {
    viewport.addEventListener(name, event => {
      if (pan?.pointerId === event.pointerId) stopPan();
    });
  }
  viewport.addEventListener("auxclick", event => {
    if (isFullscreen() && event.button === 1) event.preventDefault();
  });

  function stopPan() {
    if (!pan) return;
    const {pointerId} = pan;
    pan = null;
    viewport.classList.remove("topology-panning");
    if (viewport.hasPointerCapture(pointerId)) viewport.releasePointerCapture(pointerId);
  }

  section.querySelector("#topology-fit").addEventListener("click", () => {
    zoomMode = "fit";
    fit();
    viewport.scrollLeft = 0;
  });
  for (const [selector, factor] of [["#topology-zoom-out", zoomStep], ["#topology-zoom-in", 1 / zoomStep]]) {
    section.querySelector(selector).addEventListener("click", () => {
      zoomMode = "manual";
      setScale(scale * factor);
    });
  }
  window.addEventListener("resize", () => { if (zoomMode !== "manual") fit(); });
  clearSelection.addEventListener("click", () => {
    cards.get(selectedId)?.chainButton.focus({preventScroll: true});
    selectChain(null);
  });

  function setEditing(active) {
    if (active) closeAmplifiers(false);
    finishEdgeClick(false);
    lastPointClick = null;
    draftPositions = active ? Object.fromEntries(Object.entries(savedPositions)
      .map(([id, point]) => [id, snapPoint(point)])) : null;
    draftRoutes = active ? Object.fromEntries(Object.entries(savedRoutes)
      .map(([id, points]) => [id, points.map(snapPoint)])) : null;
    draftStyles = active ? {...savedStyles} : null;
    draftPorts = active ? structuredClone(savedPorts) : null;
    selectChain(null);
    canvas.classList.toggle("topology-editing", active);
    selectRoute(null);
    selectComponent(null);
    edit.hidden = active;
    save.hidden = cancel.hidden = !active;
    applyPositions();
    (active ? save : edit).focus({preventScroll: true});
  }

  if (editor) {
    edit.addEventListener("click", () => {
      setEditing(true);
      editStatus.textContent = "Блоки и точки маршрута привязываются к сетке. Двойной щелчок по линии переключает её форму.";
    });
    cancel.addEventListener("click", () => {
      setEditing(false);
      if (zoomMode !== "manual") fit();
      editStatus.textContent = "";
    });
    save.addEventListener("click", async () => {
      finishEdgeClick(true);
      saving = save.disabled = cancel.disabled = true;
      try {
        const csrf = editor.querySelector("#topology-layout-csrf");
        const body = new URLSearchParams({csrf_token: csrf.value, positions: JSON.stringify(draftPositions),
          edge_routes: JSON.stringify(draftRoutes), ports: JSON.stringify(draftPorts),
          edge_styles: JSON.stringify(draftStyles)});
        const response = await fetch("/api/devices/EDFA/topology-layout", {method: "POST", body});
        if (response.status === 401) { location.href = "/login"; return; }
        const data = await response.json();
        if (!response.ok) throw new Error(data.detail || "Не удалось сохранить расположение.");
        savedPositions = data.layout;
        savedRoutes = data.edge_routes;
        savedStyles = data.edge_styles ?? draftStyles;
        savedPorts = data.ports ?? draftPorts;
        setEditing(false);
        editStatus.textContent = "Расположение сохранено.";
        refresh();
      } catch (error) {
        editStatus.textContent = error.message;
      } finally {
        saving = save.disabled = cancel.disabled = false;
      }
    });
    resetRoute.addEventListener("click", () => {
      if (saving || !selectedEdge) return;
      finishEdgeClick(false);
      delete draftRoutes[selectedEdge.id];
      delete draftStyles[selectedEdge.id];
      selectRoute(selectedEdge);
      applyPositions();
      selectedEdge.hit.focus({preventScroll: true});
    });
    rotate.addEventListener("click", () => rotatePassive(selectedComponent));
    mirrorButtons.forEach((button, index) => {
      button.addEventListener("click", () => mirrorComponent(selectedComponent, 1 << index));
    });

    canvas.addEventListener("pointerdown", event => {
      if (!draftPositions || saving || drag || event.button !== 0) return;
      const handle = event.target.closest("[data-route-index]");
      const hit = event.target.closest(".topology-edge-hit");
      const card = event.target.closest("[data-node-id]");
      const port = event.target.closest("[data-output-port]");
      const point = pointerPosition(event.clientX, event.clientY);
      let item, position;
      if (!handle) lastPointClick = null;
      if (!hit) finishEdgeClick(!handle);
      if (port) {
        const index = Number(port.dataset.outputPort);
        const entry = portHandles[index];
        if (!entry?.edge) return;
        selectedPort = null;
        item = {portIndex: index};
        position = point;
      } else if (handle || hit) {
        selectComponent(null);
        const edge = handle ? selectedEdge : edgePaths.find(item => item.hit === hit);
        const index = handle ? Number(handle.dataset.routeIndex) : null;
        item = {edge, index, initialPoint: point};
        position = handle ? draftRoutes[edge.id][index] : point;
      } else if (card) {
        item = {id: card.dataset.nodeId};
        const kind = card.dataset.kind;
        selectComponent(isPassive(kind) || mirrorable(kind) ? item.id : null);
        position = positionFor(item.id);
        card.classList.add("topology-dragging");
      } else return;
      drag = {...item, pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY,
        offsetX: point.x - position.x, offsetY: point.y - position.y, moved: false};
      viewport.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    viewport.addEventListener("pointermove", event => {
      if (drag?.pointerId !== event.pointerId) return;
      if (drag.edge && !drag.moved && Math.hypot(event.clientX - drag.clientX, event.clientY - drag.clientY) < 4) return;
      if (drag.edge && drag.index === null) {
        finishEdgeClick(true);
        const index = addRoutePoint(drag.edge, drag.initialPoint);
        if (index < 0) {
          drag = null;
          return;
        }
        drag.index = index;
      }
      drag.clientX = event.clientX;
      drag.clientY = event.clientY;
      if (!drag.moved) {
        lastPointClick = null;
        drag.moved = true;
        updateDrag();
      }
    });
    for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) {
      viewport.addEventListener(name, event => {
        if (drag?.pointerId !== event.pointerId) return;
        if (name === "pointerup" && drag.moved && drag.portIndex !== undefined) {
          const point = pointerPosition(event.clientX, event.clientY);
          const target = portHandles.findIndex(port => Math.hypot(port.x - point.x, port.y - point.y) <= 8);
          if (target >= 0) changePort(drag.portIndex, target);
        } else if (name === "pointerup" && drag.moved) {
          moveDraggedItem(event.clientX, event.clientY);
        } else if (name === "pointerup" && drag.edge) {
          if (drag.index === null) clickEdge(drag.edge, drag.initialPoint);
          else clickRoutePoint(drag.edge, drag.index);
        }
        cards.get(drag.id)?.classList.remove("topology-dragging");
        cancelAnimationFrame(drag.frame);
        drag = null;
        portLayer?.querySelector(".topology-port-preview")?.remove();
      });
    }
  }

  function finishEdgeClick(commit) {
    if (!pendingEdgeClick) return;
    const {edge, point, timer} = pendingEdgeClick;
    clearTimeout(timer);
    pendingEdgeClick = null;
    if (commit && draftRoutes) addRoutePoint(edge, point);
  }

  function clickEdge(edge, point) {
    if (pendingEdgeClick?.edge === edge &&
        Math.hypot(point.x - pendingEdgeClick.point.x, point.y - pendingEdgeClick.point.y) * scale <= 6) {
      finishEdgeClick(false);
      const current = draftStyles[edge.id] ?? (draftRoutes[edge.id]?.length ? "straight" : "curved");
      const next = current === "straight" ? "curved" : "straight";
      draftStyles[edge.id] = next;
      selectRoute(edge);
      applyPositions();
      editStatus.textContent = next === "straight" ? "Прямая линия" : "Кривая линия";
      return;
    }
    finishEdgeClick(true);
    pendingEdgeClick = {edge, point, timer: setTimeout(() => finishEdgeClick(true), doubleClickDelay)};
  }

  function clickRoutePoint(edge, index) {
    const now = performance.now();
    if (lastPointClick?.edge === edge && lastPointClick.index === index &&
        now - lastPointClick.at < doubleClickDelay) {
      removeRoutePoint(edge, index);
    } else {
      lastPointClick = {edge, index, at: now};
      routeHandles.children[index]?.focus({preventScroll: true});
    }
  }

  function updateDrag() {
    if (!drag) return;
    const bounds = viewport.getBoundingClientRect();
    const scrollDelta = (point, start, end) => point < start + 28 ? -12 : point > end - 28 ? 12 : 0;
    viewport.scrollLeft += scrollDelta(drag.clientX, bounds.left, bounds.right);
    viewport.scrollTop += scrollDelta(drag.clientY, bounds.top, bounds.bottom);
    moveDraggedItem(drag.clientX, drag.clientY);
    drag.frame = requestAnimationFrame(updateDrag);
  }

  function pointerPosition(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    return {x: (clientX - rect.left) / scale, y: (clientY - rect.top) / scale};
  }

  function moveDraggedItem(clientX, clientY) {
    const point = pointerPosition(clientX, clientY);
    const x = point.x - drag.offsetX, y = point.y - drag.offsetY;
    if (drag.portIndex !== undefined) {
      const start = portHandles[drag.portIndex];
      if (!start) return;
      let preview = portLayer.querySelector(".topology-port-preview");
      if (!preview) {
        preview = svgElement("path", {class: "topology-port-preview"});
        portLayer.prepend(preview);
      }
      preview.setAttribute("d", `M${start.x} ${start.y} L${x} ${y}`);
    } else if (drag.edge) moveRoutePoint(drag.edge, drag.index, x, y);
    else moveNode(drag.id, x, y);
  }

  function positionFor(id, overrides = draftPositions ?? savedPositions) {
    const position = basePositions.get(id);
    if (Object.hasOwn(overrides, id)) return {...position, ...snapPoint(overrides[id])};
    return attachedPosition(position, overrides);
  }

  function attachedPosition(position, overrides) {
    const placement = position.placement;
    if (!placement) return position;
    const anchor = nodeBounds(positionFor(placement.anchor, overrides));
    const {width, height} = isPassive(position.kind) ? symbolSize(position.kind, position.outputs) : position;
    const gap = (placement.distance ?? 12) + Math.max(0, (height - width) / 2);
    const insetX = (position.width - width) / 2;
    const preferredLeft = anchor.x - gap - width;
    const x = placement.side === "left" && preferredLeft >= insetX
      ? preferredLeft : anchor.x + anchor.width + gap;
    const y = anchor.y + (anchor.height - position.height) / 2 + (placement.offset_y ?? 0);
    return {...position, x: x - insetX, y: Math.max(0, y)};
  }

  function nodeBounds(position, angle = 0, axes = 0) {
    if (!isPassive(position.kind)) return {...position, ...snapPoint(position)};
    const {width, height} = symbolSize(position.kind, position.outputs);
    const bounds = {...position, x: position.x + (position.width - width) / 2,
      y: position.y + (position.height - height) / 2, width, height};
    // The inlet and every outlet have offsets that are multiples of the grid step.
    const inlet = passivePort(bounds, null, angle, axes);
    bounds.x += snap(inlet.x) - inlet.x;
    bounds.y += snap(inlet.y) - inlet.y;
    const quarterTurn = angle % 180 !== 0;
    const left = quarterTurn ? bounds.x + (width - height) / 2 : bounds.x;
    const top = quarterTurn ? bounds.y + (height - width) / 2 : bounds.y;
    if (left < 0) bounds.x += Math.ceil(-left / gridStep) * gridStep;
    if (top < 0) bounds.y += Math.ceil(-top / gridStep) * gridStep;
    return bounds;
  }

  function tapDirection(kind, branch) {
    if (kind !== "optical_tap") return 0;
    return branch === "upper" ? -1 : branch === "lower" ? 1 : 0;
  }

  function outputHeight(index, count, height) {
    return height / 2 + (index - (count - 1) / 2) * splitterOutputSpacing(count);
  }

  function splitterOutputSpacing(count) {
    return (count === 2 || count === 3 ? 4 : 2) * gridStep;
  }

  function symbolSize(kind, outputs) {
    return kind === "optical_splitter"
      ? {width: splitterWidth, height: 30 + (outputs.length - 1) * splitterOutputSpacing(outputs.length)}
      : {width: tapWidth, height: tapHeight};
  }

  function defaultOutput(node, target, branch) {
    return node.kind === "optical_splitter" ? node.outputs.indexOf(target)
      : Number(Boolean(tapDirection(node.kind, branch)));
  }

  function outputIndex(node, edge, ports) {
    return ports.outputs[edge.id] ?? defaultOutput(node, edge.target, edge.branch);
  }

  function rotateVector(x, y, angle) {
    if (angle === 90) return [-y, x];
    if (angle === 180) return [-x, -y];
    if (angle === 270) return [y, -x];
    return [x, y];
  }

  function mirrorScale(axes = 0) {
    return [axes & 1 ? -1 : 1, axes & 2 ? -1 : 1];
  }

  function orientedPort(node, x, y, dx, dy, angle, axes) {
    const [sx, sy] = mirrorScale(axes);
    const [rx, ry] = rotateVector(x, y, angle);
    const [vx, vy] = rotateVector(dx, dy, angle);
    return {x: node.x + node.width / 2 + rx * sx, y: node.y + node.height / 2 + ry * sy,
      dx: vx * sx, dy: vy * sy};
  }

  function passivePort(node, index, angle = 0, axes = 0) {
    const halfWidth = node.width / 2, halfHeight = node.height / 2;
    let x = halfWidth, y = 0, dx = 1, dy = 0;
    if (index === null) {
      x = -halfWidth;
      dx = -1;
    } else if (node.kind === "optical_splitter") {
      y = outputHeight(index, node.outputs.length, node.height) - halfHeight;
    } else if (index === 1) {
      dy = tapDirection(node.kind, node.tapBranch) || 1;
      x = dx = 0;
      y = dy * halfHeight;
    }
    return orientedPort(node, x, y, dx, dy, angle, axes);
  }

  function outputPoint(from, target, branch, direction = 1) {
    if (isPassive(from.kind)) return passivePort(from, defaultOutput(from, target.id, branch));
    return {x: from.x + (direction > 0 ? from.width : 0),
      y: from.y + from.height / 2};
  }

  function snap(value) {
    return Math.round(value / gridStep) * gridStep;
  }

  function snapPoint({x, y}) {
    return {x: snap(x), y: snap(y)};
  }

  function clampPoint(x, y) {
    const clamp = value => Math.max(0, Math.min(coordinateLimit, snap(value)));
    return {x: clamp(x), y: clamp(y)};
  }

  function moveNode(id, x, y) {
    if (!draftPositions || saving || !basePositions.has(id)) return;
    const next = clampPoint(x, y);
    const current = positionFor(id);
    if (current.x === next.x && current.y === next.y) return;
    const original = attachedPosition(basePositions.get(id), draftPositions);
    if (next.x === snap(original.x) && next.y === snap(original.y)) delete draftPositions[id];
    else draftPositions[id] = next;
    applyPositions();
  }

  function movedPath(from, to, edge, ports = emptyPorts) {
    const [start, end] = connectionPorts(from, to, edge, [], ports);
    const bend = Math.max(14, Math.min(140, Math.hypot(end.x - start.x, end.y - start.y) / 2));
    const a = portLead(start, bend), b = portLead(end, bend);
    return `M${start.x} ${start.y} C${a.x} ${a.y} ${b.x} ${b.y} ${end.x} ${end.y}`;
  }

  function devicePort(node, point, clearance = 0) {
    const x = node.x + node.width / 2, y = node.y + node.height / 2;
    const dx = point.x - x, dy = point.y - y;
    if (Math.abs(dx) >= Math.abs(dy)) {
      const direction = Math.sign(dx) || 1;
      return {x: x + direction * (node.width / 2 + clearance), y, dx: direction, dy: 0};
    }
    const direction = Math.sign(dy);
    return {x, y: y + direction * (node.height / 2 + clearance), dx: 0, dy: direction};
  }

  function tvSwitchPort(node, input, axes) {
    if (input) {
      const direction = input === node.leftInput ? -1 : 1;
      return orientedPort(node, direction * (node.width / 2 - switchPortInset), 0, direction, 0, 0, axes);
    }
    const direction = node.outputSide === "bottom" ? 1 : -1;
    return orientedPort(node, 0, direction * node.height / 2, 0, direction, 0, axes);
  }

  function connectionPorts(from, to, edge, points, ports) {
    const center = node => ({x: node.x + node.width / 2, y: node.y + node.height / 2});
    const start = from.kind === "tv_switch" ? tvSwitchPort(from, null, ports.mirrors?.[from.id])
      : isPassive(from.kind)
      ? passivePort(from, outputIndex(from, edge, ports), ports.rotations[from.id], ports.mirrors?.[from.id])
      : devicePort(from, points[0] ?? center(to));
    const end = to.kind === "tv_switch" ? tvSwitchPort(to, edge.targetPort, ports.mirrors?.[to.id])
      : isPassive(to.kind)
      ? passivePort(to, null, ports.rotations[to.id], ports.mirrors?.[to.id])
      : devicePort(to, points.at(-1) ?? center(from), gridStep);
    return [start, end];
  }

  function portLead(port, length) {
    return {x: Math.max(0, port.x + port.dx * length), y: Math.max(0, port.y + port.dy * length)};
  }

  function routeVertices(from, to, edge, points, ports) {
    const [start, end] = connectionPorts(from, to, edge, points, ports);
    return [start, portLead(start, 15), ...points.map(snapPoint), portLead(end, 15), end];
  }

  function gridCorner(start, end) {
    return {x: end.x, y: start.y};
  }

  function gridRoute(vertices) {
    let path = `M${vertices[0].x} ${vertices[0].y}`;
    for (let i = 1; i < vertices.length; i++) {
      const start = vertices[i - 1], end = vertices[i];
      if (start.x !== end.x && start.y !== end.y) {
        const corner = gridCorner(start, end);
        path += ` L${corner.x} ${corner.y}`;
      }
      if (start.x !== end.x || start.y !== end.y) path += ` L${end.x} ${end.y}`;
    }
    return path;
  }

  function curvedRoute(vertices) {
    let path = `M${vertices[0].x} ${vertices[0].y}`;
    for (let i = 0; i < vertices.length - 1; i++) {
      const start = vertices[i], end = vertices[i + 1];
      const before = vertices[i - 1] ?? start, after = vertices[i + 2] ?? end;
      const firstX = start.x + (end.x - before.x) / 6;
      const firstY = start.y + (end.y - before.y) / 6;
      const lastX = end.x - (after.x - start.x) / 6;
      const lastY = end.y - (after.y - start.y) / 6;
      path += ` C${firstX} ${firstY} ${lastX} ${lastY} ${end.x} ${end.y}`;
    }
    return path;
  }

  function segmentDistance(point, start, end) {
    const dx = end.x - start.x, dy = end.y - start.y;
    const length = dx * dx + dy * dy;
    const portion = length ? ((point.x - start.x) * dx + (point.y - start.y) * dy) / length : 0;
    const t = Math.max(0, Math.min(1, portion));
    return (point.x - start.x - t * dx) ** 2 + (point.y - start.y - t * dy) ** 2;
  }

  function addRoutePoint(edge, point) {
    selectComponent(null);
    const points = draftRoutes[edge.id] ?? [];
    if (points.length >= routePointLimit) {
      selectRoute(edge);
      editStatus.textContent = "Достигнут предел точек. Выберите точку и нажмите Delete, чтобы удалить её.";
      return -1;
    }
    let index = 0;
    if (points.length) {
      const vertices = routeVertices(displayPositions.get(edge.source), displayPositions.get(edge.target),
        edge, points, draftPorts);
      let minimumDistance = Infinity;
      for (let i = 0; i < vertices.length - 1; i++) {
        const start = vertices[i], end = vertices[i + 1];
        const corner = gridCorner(start, end);
        const distance = draftStyles[edge.id] === "curved" ? segmentDistance(point, start, end)
          : Math.min(segmentDistance(point, start, corner), segmentDistance(point, corner, end));
        if (distance < minimumDistance) {
          minimumDistance = distance;
          index = Math.max(0, Math.min(points.length, i - 1));
        }
      }
    }
    points.splice(index, 0, clampPoint(point.x, point.y));
    draftRoutes[edge.id] = points;
    selectRoute(edge);
    applyPositions();
    return index;
  }

  function moveRoutePoint(edge, index, x, y) {
    if (!draftRoutes || saving) return;
    const current = draftRoutes[edge.id]?.[index];
    if (!current) return;
    const next = clampPoint(x, y);
    if (current.x === next.x && current.y === next.y) return;
    draftRoutes[edge.id][index] = next;
    applyPositions();
  }

  function removeRoutePoint(edge, index) {
    if (saving || !draftRoutes?.[edge.id]?.[index]) return;
    lastPointClick = null;
    const points = draftRoutes[edge.id];
    points.splice(index, 1);
    if (!points.length) delete draftRoutes[edge.id];
    selectRoute(edge);
    applyPositions();
    (routeHandles.children[Math.min(index, points.length - 1)] || edge.hit).focus();
  }

  function selectRoute(edge) {
    selectedEdge = edge ?? null;
    for (const item of edgePaths) {
      item.path.classList.toggle("topology-route-selected", item === selectedEdge);
      if (item.hit) {
        item.hit.setAttribute("tabindex", draftRoutes ? "0" : "-1");
        item.hit.setAttribute("aria-label", "Маршрут: " + cards.get(item.source).nodeLabel
          + " → " + cards.get(item.target).nodeLabel);
      }
    }
    if (!editor || !routeHandles) return;
    const points = edge ? draftRoutes?.[edge.id] ?? [] : [];
    resetRoute.hidden = !points.length && !draftStyles?.[edge?.id];
    routeHandles.replaceChildren(...points.map((point, index) => {
      const handle = svgElement("circle", {cx: point.x, cy: point.y, r: 7, class: "topology-route-point",
        "data-route-index": index, tabindex: "0", role: "button", "aria-label": "Точка маршрута " + (index + 1)});
      handle.addEventListener("keydown", event => {
        if (saving) return;
        if (event.key === "Delete" || event.key === "Backspace") {
          event.preventDefault();
          removeRoutePoint(edge, index);
          return;
        }
        const direction = arrowDirection(event.key);
        if (!direction) return;
        event.preventDefault();
        const step = event.shiftKey ? 40 : 10;
        const current = points[index];
        moveRoutePoint(edge, index, current.x + direction[0] * step, current.y + direction[1] * step);
        handle.scrollIntoView({block: "nearest", inline: "nearest"});
      });
      return handle;
    }));
    if (edge) editStatus.textContent = "Перетащите точки маршрута. Двойной щелчок или Delete удаляет точку.";
  }

  function selectComponent(id) {
    if (id === selectedComponent) return;
    cards.get(selectedComponent)?.classList.remove("topology-port-selection");
    selectedComponent = id;
    selectedPort = null;
    const kind = cards.get(id)?.dataset.kind;
    if (rotate) rotate.hidden = !isPassive(kind);
    updateMirrorButtons();
    if (id) {
      selectRoute(null);
      cards.get(id).classList.add("topology-port-selection");
      editStatus.textContent = isPassive(kind) ? "Перетащите линию за заполненный кружок к другому выходу."
        : "Выберите направление отражения TV Switch.";
    }
    renderPortHandles();
  }

  function rotatePassive(id) {
    if (!draftPorts || saving || !isPassive(basePositions.get(id)?.kind)) return;
    const angle = ((draftPorts.rotations[id] ?? 0) + 90) % 360;
    if (angle) draftPorts.rotations[id] = angle;
    else delete draftPorts.rotations[id];
    applyPositions();
  }

  function updateMirrorButtons() {
    const kind = cards.get(selectedComponent)?.dataset.kind;
    const axes = draftPorts?.mirrors?.[selectedComponent] ?? 0;
    mirrorButtons.forEach((button, index) => {
      if (!button) return;
      button.hidden = !mirrorable(kind);
      button.setAttribute("aria-pressed", String(Boolean(axes & (1 << index))));
    });
  }

  function mirrorComponent(id, axis) {
    if (!draftPorts || saving || !mirrorable(basePositions.get(id)?.kind)) return;
    const mirrors = draftPorts.mirrors ??= {};
    const axes = (mirrors[id] ?? 0) ^ axis;
    if (axes) mirrors[id] = axes;
    else delete mirrors[id];
    if (!Object.keys(mirrors).length) delete draftPorts.mirrors;
    updateMirrorButtons();
    applyPositions();
  }

  function changePort(from, to) {
    if (!draftPorts || saving || from === to) return;
    const edge = portHandles[from]?.edge;
    if (!edge || !portHandles[to]) return;
    const node = displayPositions.get(selectedComponent);
    const otherEdge = portHandles[to].edge;
    function assign(item, index) {
      if (index === defaultOutput(node, item.target, item.branch)) delete draftPorts.outputs[item.id];
      else draftPorts.outputs[item.id] = index;
    }
    assign(edge, to);
    if (otherEdge) assign(otherEdge, from);
    selectedPort = null;
    applyPositions();
  }

  function renderPortHandles() {
    if (!portLayer) return;
    portLayer.replaceChildren();
    portHandles = [];
    if (!draftPorts || !selectedComponent) return;
    const node = displayPositions.get(selectedComponent);
    if (!node || !isPassive(node.kind)) return;
    const count = node.kind === "optical_splitter" ? node.outputs.length : 2;
    const angle = draftPorts.rotations[node.id];
    const outputs = new Map(edgePaths.filter(edge => edge.source === node.id)
      .map(edge => [outputIndex(node, edge, draftPorts), edge]));
    for (let index = 0; index < count; index++) {
      const port = passivePort(node, index, angle, draftPorts.mirrors?.[node.id]);
      const spread = node.kind === "optical_splitter"
        ? (index - (count - 1) / 2) * (4 * gridStep - splitterOutputSpacing(count)) : 0;
      const x = Math.max(2 * gridStep, snap(port.x + port.dx * 15 - port.dy * spread));
      const y = Math.max(2 * gridStep, snap(port.y + port.dy * 15 + port.dx * spread));
      const edge = outputs.get(index);
      portHandles.push({x, y, edge});
      const guide = svgElement("path", {class: "topology-port-guide", d: `M${port.x} ${port.y} L${x} ${y}`});
      const handle = svgElement("circle", {cx: x, cy: y, r: 7, class: "topology-output-port",
        "data-output-port": index, tabindex: "0", role: "button", "aria-pressed": String(selectedPort === index),
        "aria-label": "Выход " + (index + 1) + (edge ? " → " + cards.get(edge.target).nodeLabel : " · свободен")});
      handle.classList.toggle("topology-port-occupied", Boolean(edge));
      handle.addEventListener("keydown", event => {
        if (saving || !["Enter", " "].includes(event.key)) return;
        event.preventDefault();
        if (selectedPort !== null && selectedPort !== index) changePort(selectedPort, index);
        else if (edge) {
          selectedPort = selectedPort === index ? null : index;
          renderPortHandles();
        }
        portLayer.querySelector(`[data-output-port="${index}"]`)?.focus();
      });
      portLayer.append(guide, handle);
    }
  }

  function applyPositions() {
    const positions = new Map();
    displayPositions = positions;
    const movedNodes = new Set();
    const ports = draftPorts ?? savedPorts;
    graphWidth = baseWidth;
    let nodeBottom = 0;
    for (const id of basePositions.keys()) {
      const angle = ports.rotations[id] ?? 0;
      const position = nodeBounds(positionFor(id), angle, ports.mirrors?.[id]);
      positions.set(id, position);
      const {x, y, width, height} = position;
      const initial = nodeBounds(positionFor(id, {}));
      if (x !== initial.x || y !== initial.y) movedNodes.add(id);
      const card = cards.get(id);
      Object.assign(card.style, {left: x + "px", top: y + "px",
        width: width + "px", height: height + "px"});
      card.orientSymbol?.(angle, ports.mirrors?.[id] ?? 0);
      const quarterTurn = angle % 180 !== 0;
      graphWidth = Math.max(graphWidth, x + (quarterTurn ? Math.max(width, (width + height) / 2) : width) + padding);
      nodeBottom = Math.max(nodeBottom, y + (quarterTurn ? (width + height) / 2 : height));
    }
    const routes = draftRoutes ?? savedRoutes;
    const styles = draftStyles ?? savedStyles;
    let detourCount = 0;
    for (const edge of edgePaths) {
      const {id, source, target, path, hit, defaultPath} = edge;
      const points = routes[id];
      const style = styles[id];
      let d = defaultPath;
      if (points?.length) {
        const vertices = routeVertices(positions.get(source), positions.get(target), edge, points, ports);
        d = style === "curved" ? curvedRoute(vertices) : gridRoute(vertices);
        graphWidth = Math.max(graphWidth, ...vertices.map(({x}) => x + padding));
      } else if (style === "straight") {
        d = gridRoute(routeVertices(positions.get(source), positions.get(target), edge, [], ports));
      } else if (style === "curved" || movedNodes.has(source) || movedNodes.has(target)
                 || ports.rotations[source] || ports.rotations[target]
                 || ports.mirrors?.[source] || ports.mirrors?.[target] || Object.hasOwn(ports.outputs, id)) {
        d = movedPath(positions.get(source), positions.get(target), edge, ports);
      } else if (edge.detour) {
        d = edge.detour(Math.ceil(nodeBottom / gridStep) * gridStep + ++detourCount * 15);
      }
      if (edge.drawnPath !== d) {
        path.setAttribute("d", d);
        hit?.setAttribute("d", d);
        edge.drawnPath = d;
        edge.bottom = null;
      }
    }
    // Measure after updating all paths so bounds include Bézier curves as well as manual routes.
    let contentBottom = nodeBottom;
    for (const edge of edgePaths) {
      if (edge.bottom === null) {
        const {y, height} = edge.path.getBBox();
        edge.bottom = y + height;
      }
      contentBottom = Math.max(contentBottom, edge.bottom);
    }
    graphHeight = Math.ceil(contentBottom) + padding;
    if (selectedEdge && routeHandles) {
      const points = routes[selectedEdge.id] ?? [];
      points.forEach(({x, y}, index) => {
        routeHandles.children[index]?.setAttribute("cx", x);
        routeHandles.children[index]?.setAttribute("cy", y);
      });
    }
    canvas.style.width = graphWidth + "px";
    canvas.style.height = graphHeight + "px";
    setScale(scale);
    renderPortHandles();
  }

  function selectChain(id) {
    selectedId = cards.has(id) ? id : null;
    const activeNodes = new Set();
    const activeEdges = new Set();
    if (selectedId) {
      // Traverse each direction separately so shared predecessors do not pull in sibling branches.
      for (const [from, to] of [["target", "source"], ["source", "target"]]) {
        const pending = [selectedId];
        const visited = new Set();
        while (pending.length) {
          const current = pending.pop();
          if (visited.has(current)) continue;
          visited.add(current);
          activeNodes.add(current);
          for (const edge of edgePaths) {
            if (edge[from] !== current) continue;
            activeEdges.add(edge.path);
            pending.push(edge[to]);
          }
        }
      }
    }

    canvas.classList.toggle("topology-chain-active", Boolean(selectedId));
    for (const edge of edgePaths) edge.path.classList.toggle("topology-chain-edge", activeEdges.has(edge.path));
    for (const [nodeId, card] of cards) {
      if (!card.chainButton) continue;
      card.classList.toggle("topology-chain-node", activeNodes.has(nodeId));
      card.classList.toggle("topology-chain-selected", nodeId === selectedId);
      if (isPassive(card.dataset.kind) || card.dataset.kind === "tv_switch") {
        const action = draftPositions ? "Переместить блок: " : "Выделить цепочку: ";
        card.chainButton.setAttribute("aria-label", action + card.nodeLabel);
        if (draftPositions) card.chainButton.removeAttribute("aria-pressed");
        else card.chainButton.setAttribute("aria-pressed", String(nodeId === selectedId));
      } else {
        card.chainButton.setAttribute("aria-pressed", String(nodeId === selectedId));
      }
    }
    selection.hidden = !selectedId;
    const selected = cards.get(selectedId);
    selectedNode.textContent = isPassive(selected?.dataset.kind) ? "Цепочка выделена"
      : selected ? "Цепочка · " + selected.nodeLabel : "";
  }

  function layout(nodes, edges, roots) {
    const definitions = new Map(nodes.map(node => [node.id, node]));
    const positions = new Map();
    const incoming = new Map(nodes.map(node => [node.id, []]));
    const children = new Map(nodes.map(node => [node.id, []]));
    const tapBranches = new Map(edges.filter(edge => edge.source_branch)
      .map(edge => [edge.source, edge.source_branch]));
    for (const {source, target} of edges) {
      if (!children.has(source) || !incoming.has(target)) throw new Error("Схема содержит неизвестный узел.");
      const parents = incoming.get(target);
      if (!parents.length) children.get(source).push(target);
      parents.push(source);
    }

    // The first incoming edge determines the vertical branch. All edges determine the column.
    const ranks = new Map();
    const visiting = new Set();
    function rank(id) {
      if (ranks.has(id)) return ranks.get(id);
      if (visiting.has(id)) throw new Error("Схема содержит циклическую связь.");
      visiting.add(id);
      const step = isPassive(definitions.get(id).type) ? 0 : 1;
      const value = Math.max(0, ...incoming.get(id).map(parent => rank(parent) + step));
      ranks.set(id, value);
      visiting.delete(id);
      return value;
    }
    let lane = 0;
    function place(id) {
      const {type: kind, placement, outputs, left_input: leftInput, output_side: outputSide} = definitions.get(id);
      const passive = isPassive(kind);
      const width = passive ? 182 : cardWidth;
      const height = passive ? 52 : cardHeight;
      positions.set(id, {id, x: padding + rank(id) * columnStep + (cardWidth - width) / 2,
        y: padding + lane * rowStep + (cardHeight - height) / 2, width, height, kind, placement, outputs,
        tapBranch: tapBranches.get(id), leftInput, outputSide});
      const branch = children.get(id);
      if (!branch.length) lane++;
      branch.forEach(place);
    }
    for (const id of new Set([...roots, ...incoming.keys()])) {
      if (incoming.get(id)?.length === 0) place(id);
    }
    if (positions.size !== nodes.length) throw new Error("Схема содержит недоступные узлы.");
    graphWidth = 2 * padding + cardWidth + Math.max(0, ...ranks.values()) * columnStep;
    return positions;
  }

  function svgElement(tag, attributes = {}) {
    const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    return element;
  }

  function drawEdges(edges, positions) {
    edgePaths.length = 0;
    const svg = svgElement("svg", {class: "topology-edges"});
    const defs = svgElement("defs");
    for (const [id, className] of [["edfa-direction", "topology-arrow"],
      ["edfa-chain-direction", "topology-chain-arrow"]]) {
      const marker = svgElement("marker", {id, viewBox: "0 0 8 8",
        refX: 8, refY: 4, markerWidth: 7, markerHeight: 7, orient: "auto"});
      marker.append(svgElement("path", {d: "M0 0 L8 4 L0 8 Z", class: className}));
      defs.append(marker);
    }
    svg.append(defs);
    const hits = svgElement("g", {class: "topology-edge-hits"});
    routeHandles = svgElement("g", {class: "topology-route-handles"});
    let detours = 0;
    for (const {id, source, target, source_branch: branch, target_port: targetPort} of edges) {
      const from = nodeBounds(positions.get(source));
      const to = nodeBounds(positions.get(target));
      const connection = {id, source, target, branch, targetPort};
      const switchEdge = from.kind === "tv_switch" || to.kind === "tv_switch";
      const y2 = to.y + to.height / 2;
      const {x: x1, y: y1} = outputPoint(from, to, branch);
      const x2 = isPassive(to.kind) ? to.x : to.x - gridStep;
      const middle = snap(x1 + (x2 - x1) / 2);
      const firstColumn = padding + Math.ceil((x1 + gridStep - padding) / columnStep) * columnStep;
      const lastColumnEnd = padding + cardWidth + Math.floor((x2 - gridStep - padding - cardWidth) / columnStep) * columnStep;
      // Route connections that skip a column around the cards.
      const offset = (detours % 8) * 5;
      const tap = tapDirection(from.kind, branch);
      const d = switchEdge || tap || x2 < x1 ? movedPath(from, to, connection)
        : `M${x1} ${y1} C${middle} ${y1} ${middle} ${y2} ${x2} ${y2}`;
      let detour;
      if (!switchEdge && firstColumn + cardWidth <= lastColumnEnd) {
        detours++;
        const exit = Math.min(x1 + 15 + offset, firstColumn - gridStep);
        const entrance = Math.max(x2 - 20 - offset, lastColumnEnd + gridStep);
        const lead = tap ? ` V${y1 + tap * 15}` : "";
        detour = lane => `M${x1} ${y1}${lead} H${exit} V${lane} H${entrance} V${y2} H${x2}`;
      }
      const path = svgElement("path", {d, class: "topology-edge", "data-edge-id": id,
        "aria-hidden": "true", "marker-end": "url(#edfa-direction)"});
      svg.append(path);
      const hit = editor ? svgElement("path", {d, class: "topology-edge-hit", "data-edge-id": id,
        role: "button", tabindex: "-1"}) : null;
      const edge = {...connection, path, hit, defaultPath: d, detour};
      if (hit) {
        hit.addEventListener("keydown", event => {
          if (!draftRoutes || saving || !["Enter", " "].includes(event.key)) return;
          event.preventDefault();
          const point = path.getPointAtLength(path.getTotalLength() / 2);
          const index = addRoutePoint(edge, point);
          if (index >= 0) routeHandles.children[index].focus();
        });
        hits.append(hit);
      }
      edgePaths.push(edge);
    }
    if (editor) svg.append(hits, routeHandles);
    return svg;
  }

  function arrowDirection(key) {
    return {ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1]}[key];
  }

  function bindKeyboardMove(handle, card, id) {
    handle.addEventListener("keydown", event => {
      if (!draftPositions) return;
      const direction = arrowDirection(event.key);
      if (!direction) return;
      event.preventDefault();
      const [dx, dy] = direction;
      const step = event.shiftKey ? 40 : 10;
      const {x, y} = positionFor(id);
      moveNode(id, x + dx * step, y + dy * step);
      card.scrollIntoView({block: "nearest", inline: "nearest"});
    });
  }

  function toggleChain(id) {
    if (!draftPositions) selectChain(selectedId === id ? null : id);
  }

  function makePassiveSymbol(card, node, branch) {
    card.classList.add("topology-passive");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "topology-passive-button";
    const {width, height} = symbolSize(node.type, node.outputs);
    const center = height / 2;
    const symbol = svgElement("svg", {viewBox: `0 0 ${width} ${height}`,
      "aria-hidden": "true", class: "topology-passive-symbol"});
    const tap = tapDirection(node.type, branch);
    const bodyRight = width - 3 * gridStep;
    const portCount = node.outputs?.length ?? 0;
    const top = portCount > 1 ? outputHeight(0, portCount, height) : center - gridStep;
    const bottom = portCount > 1 ? outputHeight(portCount - 1, portCount, height) : center + gridStep;
    const path = node.type === "optical_tap"
      ? `M0 ${center}H${width} M17 ${center - 8}H33V${center + 8}H17Z`
        + (tap ? ` M${width / 2} ${center}V${tap < 0 ? 0 : height}` : "")
      : `M0 ${center}H15 M15 ${top}H${bodyRight}V${bottom}H15Z M${bodyRight} ${top}L15 ${center}L${bodyRight} ${bottom} `
        + node.outputs.map((_, index) => `M${bodyRight} ${outputHeight(index, portCount, height)}H${width}`).join(" ");
    symbol.append(svgElement("path", {d: path}));
    card.orientSymbol = (angle, axes) => {
      const reflection = axes ? `scale(${mirrorScale(axes).join(",")}) ` : "";
      symbol.style.transform = reflection + `rotate(${angle}deg)`;
    };
    button.append(symbol);
    button.addEventListener("click", () => toggleChain(node.id));
    if (editor) {
      bindKeyboardMove(button, card, node.id);
      button.addEventListener("focus", () => { if (draftPorts) selectComponent(node.id); });
      button.addEventListener("keydown", event => {
        if (draftPorts && event.key.toLowerCase() === "r") rotatePassive(node.id);
      });
    }
    card.chainButton = button;
    card.searchText = node.label;
    card.append(button);
    return card;
  }

  function makeTvSwitch(card, node) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "topology-tv-switch-button";
    const bottom = node.output_side === "bottom";
    const middle = cardWidth / 2;
    const rightInput = node.left_input === "A" ? "B" : "A";
    const figure = svgElement("svg", {viewBox: `0 0 ${cardWidth} ${cardHeight}`, "aria-hidden": "true"});
    const body = svgElement("g", {class: "topology-tv-switch-geometry"});
    body.append(
      svgElement("rect", {x: 40, y: 12, width: 130, height: 56, class: "topology-tv-switch-box"}),
      svgElement("path", {class: "topology-tv-switch-lines",
        d: `M${switchPortInset} 40H64 M${cardWidth - switchPortInset} 40H146 `
          + (bottom ? `M64 40L${middle} 56V${cardHeight}` : `M146 40L${middle} 22V0`)}),
      svgElement("rect", {x: 27, y: 36, width: 9, height: 8, class: "topology-tv-switch-box"}),
      svgElement("rect", {x: 174, y: 36, width: 9, height: 8, class: "topology-tv-switch-box"}),
    );
    figure.append(body);
    const labels = [];
    for (const [label, x, y, className] of [
      [node.label, middle, bottom ? 29 : 61, "topology-tv-switch-title"],
      ["IN " + node.left_input, 26, 30, "topology-tv-switch-port"],
      ["IN " + rightInput, 184, 30, "topology-tv-switch-port"],
      ["OUT", middle + 16, bottom ? 77 : 9, "topology-tv-switch-port"],
    ]) {
      const text = svgElement("text", {x, y, "text-anchor": "middle", class: className});
      text.textContent = label;
      figure.append(text);
      labels.push({text, x, y, baseline: className === "topology-tv-switch-title" ? 10 : 7});
    }
    card.orientSymbol = (_, axes) => {
      const [sx, sy] = mirrorScale(axes);
      body.setAttribute("transform", `translate(${sx < 0 ? cardWidth : 0} ${sy < 0 ? cardHeight : 0}) scale(${sx} ${sy})`);
      for (const {text, x, y, baseline} of labels) {
        text.setAttribute("x", sx < 0 ? cardWidth - x : x);
        text.setAttribute("y", sy < 0 ? cardHeight - y + baseline : y);
      }
    };
    button.append(figure);
    button.addEventListener("click", () => toggleChain(node.id));
    if (editor) {
      bindKeyboardMove(button, card, node.id);
      button.addEventListener("focus", () => { if (draftPorts) selectComponent(node.id); });
    }
    card.chainButton = button;
    card.searchText = node.label;
    card.append(button);
    return card;
  }

  function amplifierMessage(message) {
    amplifierStatus.textContent = message;
    amplifierStatus.hidden = !message;
  }

  function paintAmplifiers() {
    const power = device => {
      const metric = device.optical_level;
      const value = Number(metric?.raw_value ?? metric?.value);
      return metric?.value != null && metric.value !== "" && Number.isFinite(value) ? value : null;
    };
    const compareNames = (a, b) => a.name.localeCompare(b.name, "et", {numeric: true});
    const sorted = [...amplifierDevices].sort((a, b) => {
      if (!amplifierOrder) return compareNames(a, b);
      const left = power(a), right = power(b);
      if (left === null || right === null) return left === right ? compareNames(a, b) : left === null ? 1 : -1;
      return (left - right) * amplifierOrder || compareNames(a, b);
    });
    amplifierSort.parentElement.setAttribute("aria-sort", amplifierOrder === 0 ? "none"
      : amplifierOrder > 0 ? "ascending" : "descending");
    const rows = sorted.map(device => {
      const row = document.createElement("tr");
      const address = document.createElement("td");
      if (device.via_pon) {
        address.colSpan = 2;
        const marker = document.createElement("span");
        marker.className = "via-pon";
        marker.textContent = "(via_pon)";
        marker.title = "TV и PON по одному волокну без ТВ-усилителя в доме";
        address.append(device.name + " ", marker);
        row.append(address);
        return row;
      }
      const link = document.createElement("a");
      link.href = "/devices/TV_Amplifires/" + encodeURIComponent(device.id);
      link.textContent = device.name;
      address.append(link);
      const cell = document.createElement("td");
      cell.className = "device-metric-cell";
      const value = document.createElement("span");
      cell.append(value);
      row.append(address, cell);
      row.metricCells = new Map([[amplifierOpticalColumn.key, {cell, value}]]);
      updateRowSummary(row, device, device, [amplifierOpticalColumn]);
      return row;
    });
    amplifierRows.replaceChildren(...rows);
    amplifierTable.hidden = !rows.length;
  }

  function syncAmplifierButton(button, expanded) {
    if (!button) return;
    button.textContent = expanded ? "−" : "+";
    button.setAttribute("aria-expanded", String(expanded));
  }

  function closeAmplifiers(focus = true) {
    if (!amplifierNode) return;
    amplifierRequest?.abort();
    amplifierRequest = null;
    const buttons = [...deviceList.querySelectorAll(".topology-amplifier-toggle[aria-expanded='true']")];
    for (const button of buttons) syncAmplifierButton(button, false);
    amplifierPanel.hidden = true;
    if (focus) {
      const target = amplifierTrigger?.isConnected ? amplifierTrigger
        : buttons.find(button => button.getClientRects().length);
      target?.focus({preventScroll: true});
    }
    amplifierTrigger = null;
    amplifierNode = null;
  }

  function showAmplifiers(id, label, button, inCatalogue) {
    closeAmplifiers(false);
    amplifierNode = id;
    amplifierTrigger = button;
    for (const trigger of deviceList.querySelectorAll(".topology-amplifier-toggle")) {
      if (trigger.dataset.edfaNode === id) syncAmplifierButton(trigger, true);
    }
    amplifierPanel.classList.toggle("topology-amplifiers-catalogue", inCatalogue);
    (inCatalogue ? deviceList : amplifierWorkspace).append(amplifierPanel);
    amplifierPanel.hidden = false;
    amplifierTitle.textContent = label;
    amplifierOrder = 0;
    amplifierDevices = [];
    paintAmplifiers();
    amplifierMessage("Загрузка…");
    amplifierClose.focus({preventScroll: true});
    loadAmplifiers();
  }

  async function loadAmplifiers() {
    if (!amplifierNode || amplifierRequest) return;
    const controller = new AbortController();
    amplifierRequest = controller;
    try {
      const response = await fetch("/api/devices/EDFA/topology/" + encodeURIComponent(amplifierNode) + "/amplifiers",
        {signal: controller.signal});
      if (response.status === 401) { location.href = "/login"; return; }
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Не удалось загрузить список");
      if (controller.signal.aborted) return;
      amplifierDevices = data.amplifiers;
      paintAmplifiers();
      amplifierMessage(amplifierDevices.length ? "" : "Нет усилителей");
    } catch (error) {
      if (controller.signal.aborted) return;
      amplifierDevices = [];
      paintAmplifiers();
      amplifierMessage(error.message);
    } finally {
      if (amplifierRequest === controller) amplifierRequest = null;
    }
  }

  amplifierClose.addEventListener("click", () => closeAmplifiers());
  amplifierSort.addEventListener("click", () => {
    amplifierOrder = amplifierOrder > 0 ? -1 : 1;
    paintAmplifiers();
  });

  function amplifierButton(id, label, inCatalogue = false) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "topology-amplifier-toggle";
    button.dataset.edfaNode = id;
    button.title = "TV-усилители";
    button.setAttribute("aria-label", "TV-усилители: " + label);
    button.setAttribute("aria-controls", amplifierPanel.id);
    syncAmplifierButton(button, amplifierNode === id);
    button.addEventListener("click", () => {
      if (amplifierNode === id) closeAmplifiers();
      else showAmplifiers(id, label, button, inCatalogue);
    });
    return button;
  }

  function makeCard(node, device, outgoing = [], branch) {
    const card = document.createElement("article");
    card.className = "topology-card";
    card.dataset.kind = node?.type || "edfa";
    if (node) {
      card.dataset.nodeId = node.id;
      card.nodeLabel = node.address_label ?? node.label;
    }
    if (isPassive(node?.type)) return makePassiveSymbol(card, node, branch);
    if (node?.type === "tv_switch") return makeTvSwitch(card, node);
    const heading = document.createElement("div");
    heading.className = "topology-card-heading";
    const label = device ? deviceLink(device) : document.createElement("span");
    if (node) label.textContent = card.nodeLabel;
    const binding = node?.type === "edfa" && !device ? "Хост в каталоге EDFA Zabbix не сопоставлен" : null;
    label.title = [node?.label, device?.display_name, binding,
      outgoing.length ? "Далее → " + outgoing.join(", ") : null].filter(Boolean).join("\n");
    heading.append(label);
    if (device && !node) {
      card.favorite = favoriteButton(device);
      heading.append(card.favorite);
    }
    if (node) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "topology-chain-toggle";
      button.textContent = "◎";
      button.title = "Выделить цепочку";
      button.setAttribute("aria-label", "Выделить цепочку: " + card.nodeLabel);
      button.setAttribute("aria-pressed", "false");
      card.chainButton = button;
      heading.insertBefore(button, card.favorite ?? null);
      button.addEventListener("click", () => toggleChain(node.id));
      if (node.type === "edfa") {
        heading.append(amplifierButton(node.id, card.nodeLabel));
      }
      card.addEventListener("click", event => {
        if (draftPositions) event.preventDefault();
        else if (!event.target.closest("a, button")) toggleChain(node.id);
      });
      if (editor) {
        const handle = document.createElement("button");
        handle.type = "button";
        handle.className = "topology-drag-handle";
        handle.textContent = "✥";
        handle.setAttribute("aria-label", "Переместить блок: " + card.nodeLabel);
        handle.title = "Перетащить или переместить стрелками";
        bindKeyboardMove(handle, card, node.id);
        heading.append(handle);
      }
    }
    card.append(heading);
    card.searchText = [node?.address_label, node?.label, device?.name, device?.technical_name, device?.address]
      .filter(Boolean).join(" ");
    if (card.dataset.kind === "edfa") {
      const metrics = document.createElement("div");
      metrics.className = "topology-metrics";
      card.metricCells = new Map();
      for (const column of columns) {
        const cell = document.createElement("div");
        cell.className = "device-metric-cell";
        const name = document.createElement("span");
        name.textContent = column.mobileLabel;
        const value = document.createElement("span");
        cell.append(name, value);
        metrics.append(cell);
        card.metricCells.set(column.key, {cell, value});
      }
      card.append(metrics);
    }
    return card;
  }

  function render(data) {
    title.textContent = data.title;
    description.textContent = data.description;
    const layoutChanged = JSON.stringify(savedPositions) !== JSON.stringify(data.layout);
    const routesChanged = JSON.stringify(savedRoutes) !== JSON.stringify(data.edge_routes);
    const styles = data.edge_styles ?? {};
    const stylesChanged = JSON.stringify(savedStyles) !== JSON.stringify(styles);
    const ports = data.ports ?? emptyPorts;
    const portsChanged = JSON.stringify(savedPorts) !== JSON.stringify(ports);
    savedPositions = data.layout;
    savedRoutes = data.edge_routes;
    savedStyles = styles;
    savedPorts = ports;
    const labels = new Map(data.nodes.map(node => [node.id, node.address_label ?? node.label]));
    const identity = device => device && [device.id, device.name, device.technical_name, device.address];
    const key = JSON.stringify([data.roots, data.edges,
      data.nodes.map(({id, type, label, address_label, placement, outputs, left_input, output_side, device}) =>
        [id, type, label, address_label, placement, outputs, left_input, output_side, identity(device)]),
      data.unplaced.map(identity)]);
    const rebuild = key !== graphKey;
    if (rebuild) {
      finishEdgeClick(false);
      basePositions = layout(data.nodes, data.edges, data.roots);
      const graph = document.createDocumentFragment();
      const defaults = new Map([...basePositions.keys()].map(id => [id, positionFor(id, {})]));
      graph.append(drawEdges(data.edges, defaults));
      baseWidth = graphWidth;
      if (draftPositions) {
        draftPositions = Object.fromEntries(Object.entries(draftPositions).filter(([id]) => basePositions.has(id)));
        const edgeIds = new Set(data.edges.map(edge => edge.id));
        draftRoutes = Object.fromEntries(Object.entries(draftRoutes).filter(([id]) => edgeIds.has(id)));
        draftStyles = Object.fromEntries(Object.entries(draftStyles).filter(([id]) => edgeIds.has(id)));
        draftPorts.rotations = Object.fromEntries(Object.entries(draftPorts.rotations)
          .filter(([id]) => isPassive(basePositions.get(id)?.kind)));
        draftPorts.outputs = Object.fromEntries(Object.entries(draftPorts.outputs).filter(([id]) => edgeIds.has(id)));
        if (draftPorts.mirrors) {
          draftPorts.mirrors = Object.fromEntries(Object.entries(draftPorts.mirrors)
            .filter(([id]) => mirrorable(basePositions.get(id)?.kind)));
        }
      }
      cards.clear();
      for (const node of data.nodes) {
        const {id} = node;
        const edges = data.edges.filter(edge => edge.source === id);
        const outgoing = edges.map(edge => labels.get(edge.target));
        const card = makeCard(node, node.device, outgoing, edges.find(edge => edge.source_branch)?.source_branch);
        cards.set(id, card);
        graph.append(card);
      }
      if (editor) {
        portLayer = svgElement("svg", {class: "topology-port-editor"});
        graph.append(portLayer);
      }
      canvas.replaceChildren(graph);
      unplacedList.replaceChildren(...data.unplaced.map(device => {
        const card = makeCard(null, device);
        cards.set("zabbix:" + device.id, card);
        return card;
      }));
      unplaced.hidden = !data.unplaced.length;
      graphKey = key;
      selectChain(selectedId);
      selectRoute(edgePaths.find(edge => edge.id === selectedEdge?.id));
      if (!cards.has(selectedComponent)) selectComponent(null);
      else cards.get(selectedComponent).classList.add("topology-port-selection");
      if (edit) edit.disabled = false;
    }
    if (rebuild || ((layoutChanged || routesChanged || stylesChanged || portsChanged) && !draftPositions)) applyPositions();
    const updateCard = (card, device) => {
      if (card.metricCells) {
        updateRowSummary(card, device, device || {});
        for (const {cell, value} of card.metricCells.values()) {
          if (cell.dataset.metricState === "unknown") {
            value.title = device ? "В Zabbix нет текущего значения" : "Хост в каталоге EDFA Zabbix не сопоставлен";
          }
        }
      }
      if (card.favorite && !card.favorite.disabled &&
          card.favorite.dataset.favorite !== String(Boolean(device.favorite))) {
        const replacement = favoriteButton(device);
        const focused = document.activeElement === card.favorite;
        card.favorite.replaceWith(replacement);
        card.favorite = replacement;
        if (focused) replacement.focus({preventScroll: true});
      }
    };
    for (const node of data.nodes) updateCard(cards.get(node.id), node.device);
    for (const device of data.unplaced) updateCard(cards.get("zabbix:" + device.id), device);
    topologyError = data.error || "";
    if (amplifierNode && !cards.has(amplifierNode)) closeAmplifiers(false);
    else loadAmplifiers();
    if (zoomMode !== "manual" && !draftPositions) fit();
  }

  const normalize = value => value.toLowerCase().normalize("NFD").replace(/([a-z])\p{M}+/gu, "$1").normalize("NFC")
    .replace(/[-_\s]+/g, " ").trim();
  function search(value, reveal = false) {
    const query = normalize(value);
    const matches = [];
    for (const card of cards.values()) {
      const match = Boolean(query && normalize(card.searchText).includes(query));
      card.classList.toggle("topology-match", match);
      if (match) matches.push(card);
    }
    if (reveal && matches.length) matches[0].scrollIntoView({block: "nearest", inline: "nearest"});
    return [query ? "Совпадений: " + matches.length : "", topologyError].filter(Boolean).join(" · ");
  }
  return {section, render, search, amplifierButton, closeAmplifiers, loadAmplifiers};
}
