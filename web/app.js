const REFRESH_MS = 5 * 60 * 1000;

const GATEWAY_COLORS = [
  '#58a6ff', '#f78166', '#3fb950', '#d29922', '#bc8cff',
  '#39d353', '#ff7b72', '#79c0ff', '#ffa657', '#d2a8ff',
];

const state = {
  window: '24h',
  nodeId: null,
  selFrom: null,
  selTo: null,
  settings: {
    snrWeight: 1.0,
    minHearings: 1,
    circleOpacity: 0.08,
    markerSize: 8,
  },
  gatewayColors: {},
  colorIdx: 0,
  trackedNodes: [],
  knownNodes: [],
  virtualNodes: [],
  showKnownNodes: false,
  config: null,
  enums: {
    hardware_models: [],
    device_roles: [],
    region_codes: [],
    modem_presets: [],
    channel_roles: [],
  },
  lastRangeData: null,
  nodeDetails: null,
  textMessages: [],
  selectedMessageKey: null,
};

let map;
let markerLayer;
let circleLayer;
let lineLayer;
let knownNodeLayer;
let messageLayer;
let chart = null;
let chartData = null;
let refreshTimer = null;
let virtualPickerMap = null;
let virtualPickerMarker = null;

function initMap() {
  map = L.map('map', { zoomControl: true }).setView([52.0, 19.0], 7);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '© OpenStreetMap contributors',
    maxZoom: 19,
  }).addTo(map);

  markerLayer = L.layerGroup().addTo(map);
  circleLayer = L.layerGroup().addTo(map);
  lineLayer = L.layerGroup().addTo(map);
  knownNodeLayer = L.layerGroup().addTo(map);
  messageLayer = L.layerGroup().addTo(map);

  map.on('moveend', () => {
    if (state.showKnownNodes) renderKnownNodes();
  });
}

function colorFor(gatewayId) {
  if (!state.gatewayColors[gatewayId]) {
    state.gatewayColors[gatewayId] = GATEWAY_COLORS[state.colorIdx % GATEWAY_COLORS.length];
    state.colorIdx += 1;
  }
  return state.gatewayColors[gatewayId];
}

async function apiFetch(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let data = null;

  if (text) {
    try {
      data = JSON.parse(text);
    } catch (err) {
      data = { error: text };
    }
  }

  if (!response.ok) {
    throw new Error(data?.error || `HTTP ${response.status}`);
  }

  return data;
}

function nodeParam() {
  return state.nodeId ? `&node_id=${encodeURIComponent(state.nodeId)}` : '';
}

function buildRangeUrl() {
  const from = state.selFrom ?? 0;
  const to = state.selTo ?? Math.floor(Date.now() / 1000);
  const settings = state.settings;
  return `/api/range-data?from=${from}&to=${to}&snr_weight=${settings.snrWeight}&min_hearings=${settings.minHearings}${nodeParam()}`;
}

function updateKnownNodeCount(count) {
  document.getElementById('known-node-count').textContent = String(count);
}

function renderMap(data) {
  state.lastRangeData = data;
  markerLayer.clearLayers();
  circleLayer.clearLayers();
  lineLayer.clearLayers();

  const bounds = [];
  const settings = state.settings;
  const reportedNode = state.nodeDetails?.lat != null && state.nodeDetails?.lon != null
    ? state.nodeDetails
    : null;

  if (data.estimated_position) {
    const pos = data.estimated_position;
    const latLng = [pos.lat, pos.lon];
    bounds.push(latLng);

    if (pos.confidence_radius_km > 0) {
      L.circle(latLng, {
        radius: pos.confidence_radius_km * 1000,
        color: '#f78166',
        fillColor: '#f78166',
        fillOpacity: settings.circleOpacity,
        weight: 2,
        dashArray: '6 4',
      }).addTo(circleLayer);
    }

    const starIcon = L.divIcon({
      html: '<div style="font-size:22px;line-height:1;filter:drop-shadow(0 0 3px #000)">★</div>',
      className: '',
      iconSize: [22, 22],
      iconAnchor: [11, 11],
    });

    L.marker(latLng, { icon: starIcon })
      .bindPopup(`<b>Estimated position</b><br>${pos.lat}, ${pos.lon}<br>Radius: ${pos.confidence_radius_km} km`)
      .addTo(markerLayer);

    document.getElementById('pos-highlight').classList.remove('hidden');
    document.getElementById('stat-position').textContent = `${pos.lat}, ${pos.lon}`;
    document.getElementById('stat-radius').textContent = `± ${pos.confidence_radius_km} km`;
  } else if (reportedNode) {
    document.getElementById('pos-highlight').classList.remove('hidden');
    document.getElementById('stat-position').textContent = `${reportedNode.lat}, ${reportedNode.lon}`;
    document.getElementById('stat-radius').textContent = 'Self-reported by node';
  } else {
    document.getElementById('pos-highlight').classList.add('hidden');
    document.getElementById('stat-position').textContent = '—';
    document.getElementById('stat-radius').textContent = '—';
  }

  if (reportedNode) {
    const latLng = [reportedNode.lat, reportedNode.lon];
    bounds.push(latLng);

    L.circleMarker(latLng, {
      radius: 8,
      fillColor: '#3fb950',
      color: '#ffffff',
      weight: 2,
      opacity: 1,
      fillOpacity: 0.8,
    }).bindPopup(`
      <b>Reported node position</b><br>
      ${escapeHtml(reportedNode.long_name || reportedNode.short_name || reportedNode.node_id)}<br>
      ID: ${escapeHtml(reportedNode.node_id)}${reportedNode.hex_id ? ` (${escapeHtml(reportedNode.hex_id)})` : ''}<br>
      ${reportedNode.lat}, ${reportedNode.lon}
    `).addTo(markerLayer);

    document.getElementById('stat-reported-position').textContent = `${reportedNode.lat}, ${reportedNode.lon}`;

    if (data.estimated_position) {
      L.polyline([latLng, [data.estimated_position.lat, data.estimated_position.lon]], {
        color: '#3fb950',
        weight: 2,
        opacity: 0.65,
        dashArray: '8 4',
      }).addTo(lineLayer);
    }
  } else {
    document.getElementById('stat-reported-position').textContent = '—';
  }

  for (const gateway of data.gateways || []) {
    if (gateway.lat == null || gateway.lon == null) continue;

    const latLng = [gateway.lat, gateway.lon];
    bounds.push(latLng);

    const color = colorFor(gateway.node_id);
    if (data.estimated_position) {
      L.polyline([latLng, [data.estimated_position.lat, data.estimated_position.lon]], {
        color,
        weight: 1.5,
        opacity: 0.45,
        dashArray: '4 4',
      }).addTo(lineLayer);
    }

    const radius = settings.markerSize + Math.round(gateway.weight * 10);
    L.circleMarker(latLng, {
      radius,
      fillColor: color,
      color: '#fff',
      weight: 1.5,
      opacity: 1,
      fillOpacity: 0.4 + gateway.weight * 0.5,
    }).bindPopup(`
      <b>${escapeHtml(gateway.name)}</b><br>
      Heard: ${gateway.hearing_count}x<br>
      Last: ${fmtTime(gateway.last_heard)}<br>
      SNR: ${gateway.avg_snr != null ? Number(gateway.avg_snr).toFixed(1) + ' dB' : '—'}<br>
      RSSI: ${gateway.avg_rssi != null ? Math.round(gateway.avg_rssi) + ' dBm' : '—'}<br>
      Weight: ${(gateway.weight * 100).toFixed(1)}%
    `).addTo(markerLayer);
  }

  if (bounds.length > 1) {
    try {
      map.fitBounds(bounds, { padding: [50, 50], maxZoom: 13 });
    } catch (err) {}
  }

  renderKnownNodes();
}

function renderKnownNodes() {
  knownNodeLayer.clearLayers();

  if (!state.showKnownNodes || !state.knownNodes.length) {
    updateKnownNodeCount(0);
    return;
  }

  const bounds = map.getBounds();
  const currentGatewayIds = new Set((state.lastRangeData?.gateways || []).map((gateway) => String(gateway.node_id)));
  let visibleCount = 0;

  for (const node of state.knownNodes) {
    if (node.lat == null || node.lon == null) continue;
    if (bounds && !bounds.contains([node.lat, node.lon])) continue;
    if (currentGatewayIds.has(String(node.node_id))) continue;

    visibleCount += 1;

    const fillColor = node.is_virtual ? '#f78166' : (node.is_tracked ? '#58a6ff' : '#6e7681');
    const fillOpacity = node.is_virtual ? 0.45 : (node.is_tracked ? 0.55 : 0.28);

    L.circleMarker([node.lat, node.lon], {
      radius: 5,
      color: '#9da7b3',
      weight: 1,
      fillColor,
      fillOpacity,
      dashArray: node.is_tracked || node.is_virtual ? null : '2 2',
    }).bindPopup(`
      <b>${escapeHtml(node.long_name || node.short_name || node.label || node.node_id)}</b><br>
      ID: ${escapeHtml(node.node_id)}${node.hex_id ? ` (${escapeHtml(node.hex_id)})` : ''}<br>
      ${node.is_virtual ? 'Virtual node<br>' : ''}
      ${node.is_tracked ? 'Tracked node<br>' : ''}
      ${node.last_heard ? `Last heard: ${fmtTime(node.last_heard)}<br>` : ''}
      ${node.lat}, ${node.lon}
    `).addTo(knownNodeLayer);
  }

  updateKnownNodeCount(visibleCount);
}

function setHelperStatus(elementId, message, type = '') {
  const element = document.getElementById(elementId);
  if (!element) return;

  element.textContent = message === 'ok'
    ? `Updated ${new Date().toLocaleTimeString('en-GB')}`
    : message;
  element.className = 'helper';
  if (message === 'ok') {
    element.classList.add('ok');
  } else if (type) {
    element.classList.add(type);
  }
}

function humanizeKey(value) {
  return String(value || '')
    .replaceAll('.', ' ')
    .replaceAll('_', ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function isLikelyTimeField(key) {
  return /(?:^|_)(?:time|timestamp|heard|updated_at|created_at|seen_at|refreshed_at)$/.test(String(key || ''));
}

function safeJson(value) {
  try {
    return JSON.stringify(value, null, Array.isArray(value) ? 0 : 2);
  } catch (err) {
    return String(value);
  }
}

function formatDetailValue(key, value) {
  if (value == null || value === '') return '—';

  if (typeof value === 'boolean') {
    return value ? 'Yes' : 'No';
  }

  if (typeof value === 'number') {
    if (isLikelyTimeField(key) && value > 1000000000) {
      return fmtTime(value);
    }
    if (Number.isInteger(value)) return String(value);
    return value.toFixed(Math.abs(value) >= 10 ? 2 : 6).replace(/\.?0+$/, '');
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return '—';
    if (isLikelyTimeField(key)) {
      const parsed = Date.parse(trimmed);
      if (!Number.isNaN(parsed)) {
        return new Date(parsed).toLocaleString('en-GB', { hour12: false });
      }
    }
    return trimmed;
  }

  if (Array.isArray(value)) {
    return value.length ? safeJson(value) : '[]';
  }

  if (typeof value === 'object') {
    return safeJson(value);
  }

  return String(value);
}

function buildNodeDetailEntries(node) {
  if (!node) return [];

  const entries = [
    ['Node ID', node.node_id],
    ['Hex ID', node.hex_id],
    ['Tracked label', node.tracked_label],
    ['Long name', node.long_name],
    ['Short name', node.short_name],
    ['Virtual node', node.is_virtual],
    ['Latitude', node.lat],
    ['Longitude', node.lon],
    ['Altitude', node.altitude],
    ['Last heard', node.last_heard],
    ['MQTT direct possible', node.mqtt_direct_possible],
    ['MQTT connection state updated at', node.mqtt_connection_state_updated_at],
  ];

  const seenApiKeys = new Set([
    'node_id',
    'node_id_hex',
    'long_name',
    'short_name',
    'latitude',
    'longitude',
    'altitude',
    'mqtt_connection_state_updated_at',
  ]);

  const apiNode = node.api_node && typeof node.api_node === 'object' ? node.api_node : null;
  if (apiNode) {
    for (const key of Object.keys(apiNode).sort()) {
      if (seenApiKeys.has(key)) continue;
      entries.push([`API ${humanizeKey(key)}`, apiNode[key]]);
    }
  }

  const virtualProfile = node.virtual_profile && typeof node.virtual_profile === 'object'
    ? node.virtual_profile
    : null;
  if (virtualProfile) {
    for (const key of Object.keys(virtualProfile).sort()) {
      if (['node_id', 'long_name', 'short_name', 'hex_id', 'lat', 'lon', 'altitude'].includes(key)) continue;
      entries.push([`Virtual ${humanizeKey(key)}`, virtualProfile[key]]);
    }
  }

  return entries.filter(([, value]) => value != null && value !== '');
}

function renderNodeDetails(node, placeholder = 'No tracked node selected.') {
  const grid = document.getElementById('node-details-grid');
  grid.innerHTML = '';

  if (!node) {
    const card = document.createElement('div');
    card.className = 'detail-card';
    card.innerHTML = `<div class="label">Status</div><div class="value">${escapeHtml(placeholder)}</div>`;
    grid.appendChild(card);
    return;
  }

  const entries = buildNodeDetailEntries(node);
  if (!entries.length) {
    const card = document.createElement('div');
    card.className = 'detail-card';
    card.innerHTML = '<div class="label">Status</div><div class="value">No parameter data available.</div>';
    grid.appendChild(card);
    return;
  }

  for (const [label, value] of entries) {
    const card = document.createElement('div');
    card.className = 'detail-card';

    const labelEl = document.createElement('div');
    labelEl.className = 'label';
    labelEl.textContent = label;

    const valueEl = document.createElement('div');
    valueEl.className = 'value';
    valueEl.textContent = formatDetailValue(label.toLowerCase().replaceAll(' ', '_'), value);

    card.appendChild(labelEl);
    card.appendChild(valueEl);
    grid.appendChild(card);
  }
}

function isBroadcastNodeId(value) {
  return String(value || '') === '4294967295';
}

function describeMessageDestination(message) {
  if (!message?.to_node_id || isBroadcastNodeId(message.to_node_id)) {
    return 'Broadcast';
  }
  return `To ${message.to_node_id}`;
}

function updateMessageOverlayButton() {
  const button = document.getElementById('btn-clear-message-map');
  button.style.display = state.selectedMessageKey ? '' : 'none';
}

function clearMessageMap({ preserveSelection = false } = {}) {
  if (messageLayer) {
    messageLayer.clearLayers();
  }
  if (!preserveSelection) {
    state.selectedMessageKey = null;
  }
  updateMessageOverlayButton();
  renderTextMessages();
}

function renderTextMessages(placeholder = 'No outgoing messages in this window.') {
  const root = document.getElementById('text-messages-list');
  root.innerHTML = '';

  if (!state.textMessages.length) {
    root.innerHTML = `<div style="padding:16px;color:var(--muted);font-size:0.82rem;">${escapeHtml(placeholder)}</div>`;
    updateMessageOverlayButton();
    return;
  }

  for (const message of state.textMessages) {
    const item = document.createElement('div');
    item.className = 'message-item';
    if (String(message.message_key) === String(state.selectedMessageKey)) {
      item.classList.add('active');
    }

    const body = document.createElement('div');
    body.style.flex = '1';

    const title = document.createElement('div');
    title.className = 'message-item-title';
    title.textContent = message.text || '(empty text message)';

    const meta = document.createElement('div');
    meta.className = 'message-item-meta';
    meta.textContent = [
      fmtTime(message.first_seen),
      describeMessageDestination(message),
      message.channel_id ? `Channel ${message.channel_id}` : (message.channel != null ? `Channel #${message.channel}` : null),
      `${message.reception_count} receptions`,
      `${message.gateway_count} gateways`,
      `${message.mapped_count} mapped`,
      message.best_snr != null ? `Best SNR ${Number(message.best_snr).toFixed(1)} dB` : null,
      message.best_rssi != null ? `Best RSSI ${Math.round(message.best_rssi)} dBm` : null,
      message.source ? `Source ${message.source}` : null,
    ].filter(Boolean).join(' · ');

    body.appendChild(title);
    body.appendChild(meta);

    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.flexDirection = 'column';
    actions.style.gap = '6px';
    actions.style.alignItems = 'flex-end';

    const mapButton = document.createElement('button');
    mapButton.className = 'btn';
    mapButton.textContent = String(message.message_key) === String(state.selectedMessageKey) ? 'Mapped' : 'Map';
    mapButton.addEventListener('click', () => showMessageOnMap(message.message_key));

    actions.appendChild(mapButton);
    item.appendChild(body);
    item.appendChild(actions);
    root.appendChild(item);
  }

  updateMessageOverlayButton();
}

async function loadNodeDetails({ refresh = false } = {}) {
  if (!state.nodeId) {
    state.nodeDetails = null;
    renderNodeDetails(null);
    updateMqttPanel();
    setHelperStatus('node-details-status', 'No tracked nodes');
    return;
  }

  setHelperStatus('node-details-status', 'Loading…');

  try {
    const payload = await apiFetch(`/api/node-details?node_id=${encodeURIComponent(state.nodeId)}${refresh ? '&refresh=1' : ''}`);
    state.nodeDetails = payload.node || null;
    renderNodeDetails(state.nodeDetails, 'No node details available.');
    updateMqttPanel();
    setHelperStatus('node-details-status', 'ok');
  } catch (err) {
    state.nodeDetails = null;
    renderNodeDetails(null, err.message);
    updateMqttPanel();
    setHelperStatus('node-details-status', err.message, 'error');
  }
}

function messageWindowLabel() {
  return state.window === 'all' ? 'all data' : state.window;
}

async function loadTextMessages({ refresh = false } = {}) {
  if (!state.nodeId) {
    state.textMessages = [];
    clearMessageMap();
    renderTextMessages('No tracked nodes.');
    document.getElementById('text-messages-meta').textContent = '';
    setHelperStatus('text-messages-status', 'No tracked nodes');
    return;
  }

  setHelperStatus('text-messages-status', refresh ? 'Refreshing from source…' : 'Loading…');

  try {
    const payload = await apiFetch(`/api/text-messages?node_id=${encodeURIComponent(state.nodeId)}&window=${encodeURIComponent(state.window)}&limit=250${refresh ? '&refresh=1' : ''}`);
    state.textMessages = payload.messages || [];
    document.getElementById('text-messages-meta').textContent = `${state.textMessages.length} message(s) · Window ${messageWindowLabel()}`;

    if (state.selectedMessageKey && !state.textMessages.some((message) => String(message.message_key) === String(state.selectedMessageKey))) {
      clearMessageMap();
    } else {
      renderTextMessages();
    }

    if (!state.textMessages.length) {
      renderTextMessages();
    }

    setHelperStatus('text-messages-status', 'ok');
  } catch (err) {
    state.textMessages = [];
    clearMessageMap();
    renderTextMessages(err.message);
    document.getElementById('text-messages-meta').textContent = '';
    setHelperStatus('text-messages-status', err.message, 'error');
  }
}

function addOverlayMarker(lat, lon, { color, radius = 7, popupHtml }) {
  const marker = L.circleMarker([lat, lon], {
    radius,
    color: '#ffffff',
    weight: 1.5,
    fillColor: color,
    fillOpacity: 0.8,
    opacity: 1,
  });

  if (popupHtml) {
    marker.bindPopup(popupHtml);
  }

  marker.addTo(messageLayer);
  return marker;
}

function renderMessageOverlay(payload) {
  messageLayer.clearLayers();

  const bounds = [];
  const sender = payload.sender;
  const recipient = payload.recipient;
  const message = payload.message;

  if (sender?.lat != null && sender?.lon != null) {
    const popupHtml = `
      <b>Sender</b><br>
      ${escapeHtml(sender.long_name || sender.short_name || sender.node_id)}<br>
      ID: ${escapeHtml(sender.node_id)}${sender.hex_id ? ` (${escapeHtml(sender.hex_id)})` : ''}<br>
      ${sender.lat}, ${sender.lon}
    `;
    addOverlayMarker(sender.lat, sender.lon, { color: '#58a6ff', radius: 9, popupHtml });
    bounds.push([sender.lat, sender.lon]);
  }

  if (recipient?.lat != null && recipient?.lon != null) {
    const popupHtml = `
      <b>Recipient</b><br>
      ${escapeHtml(recipient.long_name || recipient.short_name || recipient.node_id)}<br>
      ID: ${escapeHtml(recipient.node_id)}${recipient.hex_id ? ` (${escapeHtml(recipient.hex_id)})` : ''}<br>
      ${recipient.lat}, ${recipient.lon}
    `;
    addOverlayMarker(recipient.lat, recipient.lon, { color: '#3fb950', radius: 8, popupHtml });
    bounds.push([recipient.lat, recipient.lon]);
  }

  if (sender?.lat != null && sender?.lon != null && recipient?.lat != null && recipient?.lon != null) {
    L.polyline([[sender.lat, sender.lon], [recipient.lat, recipient.lon]], {
      color: '#3fb950',
      weight: 2,
      opacity: 0.85,
    }).addTo(messageLayer);
  }

  for (const point of payload.points || []) {
    if (point.gateway_lat == null || point.gateway_lon == null) continue;

    const popupHtml = `
      <b>${escapeHtml(point.gateway_name || point.gateway_id || 'Gateway')}</b><br>
      ID: ${escapeHtml(point.gateway_id || '—')}<br>
      Receptions: ${point.reception_count}<br>
      First: ${fmtTime(point.first_seen)}<br>
      Last: ${fmtTime(point.last_seen)}<br>
      Best SNR: ${point.best_snr != null ? `${Number(point.best_snr).toFixed(1)} dB` : '—'}<br>
      Best RSSI: ${point.best_rssi != null ? `${Math.round(point.best_rssi)} dBm` : '—'}
    `;

    addOverlayMarker(point.gateway_lat, point.gateway_lon, {
      color: '#d29922',
      radius: Math.min(12, 5 + Number(point.reception_count || 1)),
      popupHtml,
    });
    bounds.push([point.gateway_lat, point.gateway_lon]);

    if (sender?.lat != null && sender?.lon != null) {
      L.polyline([[sender.lat, sender.lon], [point.gateway_lat, point.gateway_lon]], {
        color: '#d29922',
        weight: 1.5,
        opacity: 0.5,
        dashArray: '4 4',
      }).addTo(messageLayer);
    }
  }

  if (!bounds.length) {
    setHelperStatus('text-messages-status', 'Message loaded, but there are no coordinates to display.');
    return;
  }

  if (bounds.length > 1) {
    map.fitBounds(bounds, { padding: [50, 50], maxZoom: 13 });
  } else if (bounds.length === 1) {
    map.setView(bounds[0], Math.max(map.getZoom(), 12));
  }

  setHelperStatus(
    'text-messages-status',
    `Mapped message from ${fmtTime(message.first_seen)} · ${message.gateway_count} gateway(s)`
  );
}

async function showMessageOnMap(messageKey) {
  if (!state.nodeId) return;

  setHelperStatus('text-messages-status', 'Loading map overlay…');

  try {
    const payload = await apiFetch(`/api/text-messages/${encodeURIComponent(messageKey)}/map?node_id=${encodeURIComponent(state.nodeId)}`);
    state.selectedMessageKey = String(messageKey);
    renderMessageOverlay(payload);
    renderTextMessages();
  } catch (err) {
    setHelperStatus('text-messages-status', err.message, 'error');
  }
}

function renderStats(data) {
  document.getElementById('stat-messages').textContent = data.total_messages ?? '—';
  document.getElementById('stat-gateways').textContent = (data.gateways || []).length;
}

function renderTable(data) {
  const tbody = document.getElementById('gw-tbody');
  tbody.innerHTML = '';

  const gateways = data.gateways || [];
  if (!gateways.length) {
    tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:16px;color:var(--muted)">No hearing data for this range</td></tr>';
    return;
  }

  for (const gateway of gateways) {
    const color = colorFor(gateway.node_id);
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td><span class="gw-dot" style="background:${color}"></span>${escapeHtml(gateway.name || gateway.node_id)}</td>
      <td>${fmtTimeShort(gateway.last_heard)}</td>
      <td>${gateway.hearing_count}</td>
      <td>${gateway.avg_snr != null ? Number(gateway.avg_snr).toFixed(1) : '—'}</td>
      <td>${gateway.avg_rssi != null ? Math.round(gateway.avg_rssi) : '—'}</td>
    `;
    tr.addEventListener('click', () => {
      if (gateway.lat != null && gateway.lon != null) {
        map.setView([gateway.lat, gateway.lon], 13);
      }
    });
    tbody.appendChild(tr);
  }
}

function buildChartDatasets(hearings) {
  const grouped = {};

  for (const hearing of hearings) {
    if (!grouped[hearing.gateway_id]) {
      grouped[hearing.gateway_id] = {
        name: hearing.gateway_name || hearing.gateway_id,
        points: [],
      };
    }

    grouped[hearing.gateway_id].points.push({
      x: hearing.timestamp * 1000,
      y: hearing.snr ?? 0,
    });
  }

  return Object.entries(grouped).map(([gatewayId, value]) => {
    const color = colorFor(gatewayId);
    return {
      label: value.name,
      data: value.points.sort((left, right) => left.x - right.x),
      borderColor: color,
      backgroundColor: `${color}55`,
      pointBackgroundColor: color,
      pointRadius: 4,
      pointHoverRadius: 6,
      borderWidth: 1.5,
      tension: 0.3,
      fill: false,
    };
  });
}

function initChart(hearings) {
  const canvas = document.getElementById('timeline-chart');
  const wrap = document.getElementById('chart-wrap');
  canvas.width = wrap.clientWidth;
  canvas.height = wrap.clientHeight;

  if (chart) {
    chart.destroy();
    chart = null;
  }

  chart = new Chart(canvas, {
    type: 'line',
    data: { datasets: buildChartDatasets(hearings) },
    options: {
      animation: false,
      responsive: false,
      interaction: { mode: 'nearest', axis: 'x', intersect: false },
      plugins: {
        legend: {
          position: 'top',
          align: 'start',
          labels: { color: '#8b949e', font: { size: 11 }, boxWidth: 10, padding: 12 },
        },
        tooltip: {
          backgroundColor: '#161b22',
          borderColor: '#21262d',
          borderWidth: 1,
          titleColor: '#e6edf3',
          bodyColor: '#8b949e',
          callbacks: {
            title: (items) => fmtTime(items[0].parsed.x / 1000),
            label: (item) => ` ${item.dataset.label}: ${item.parsed.y?.toFixed(1)} dB SNR`,
          },
        },
      },
      scales: {
        x: {
          type: 'time',
          time: { tooltipFormat: 'yyyy-MM-dd HH:mm' },
          ticks: { color: '#8b949e', font: { size: 10 }, maxRotation: 0 },
          grid: { color: '#1c2128' },
        },
        y: {
          title: { display: true, text: 'SNR (dB)', color: '#8b949e', font: { size: 10 } },
          ticks: { color: '#8b949e', font: { size: 10 } },
          grid: { color: '#1c2128' },
        },
      },
    },
  });

  initDragSelect(canvas);
}

function initDragSelect(canvas) {
  if (canvas._dragInit) return;
  canvas._dragInit = true;

  const overlay = document.getElementById('sel-overlay');
  let dragging = false;
  let startX = 0;
  let endX = 0;

  function chartAreaX() {
    return chart.chartArea?.left ?? 0;
  }

  function canvasXtoTime(px) {
    const scale = chart.scales.x;
    return scale.getValueForPixel(px);
  }

  canvas.addEventListener('mousedown', (event) => {
    const rect = canvas.getBoundingClientRect();
    startX = event.clientX - rect.left;
    if (startX < chartAreaX()) return;
    dragging = true;
    endX = startX;
    overlay.style.display = 'none';
  });

  canvas.addEventListener('mousemove', (event) => {
    if (!dragging) return;
    const rect = canvas.getBoundingClientRect();
    endX = event.clientX - rect.left;
    const left = Math.min(startX, endX);
    const width = Math.abs(endX - startX);
    overlay.style.left = `${left}px`;
    overlay.style.width = `${width}px`;
    overlay.style.display = width > 4 ? 'block' : 'none';
  });

  canvas.addEventListener('mouseup', (event) => {
    if (!dragging) return;
    dragging = false;
    const rect = canvas.getBoundingClientRect();
    endX = event.clientX - rect.left;

    if (Math.abs(endX - startX) < 8) {
      clearSelection();
      return;
    }

    const t1 = canvasXtoTime(Math.min(startX, endX));
    const t2 = canvasXtoTime(Math.max(startX, endX));
    if (!t1 || !t2) return;

    state.selFrom = Math.floor(t1 / 1000);
    state.selTo = Math.floor(t2 / 1000);
    overlay.style.display = 'block';
    updateRangeInfo();
    loadRangeData();
  });

  canvas.addEventListener('mouseleave', () => {
    if (!dragging) return;
    dragging = false;
    if (Math.abs(endX - startX) < 8) clearSelection();
  });
}

function clearSelection() {
  state.selFrom = null;
  state.selTo = null;
  document.getElementById('sel-overlay').style.display = 'none';
  document.getElementById('btn-clear-range').style.display = 'none';
  document.getElementById('range-info').textContent = '';
  loadAndRender();
}

function updateRangeInfo() {
  if (!state.selFrom || !state.selTo) return;
  document.getElementById('range-info').textContent = `${fmtTime(state.selFrom)} → ${fmtTime(state.selTo)}`;
  document.getElementById('btn-clear-range').style.display = '';
}

async function loadConfig() {
  state.config = await apiFetch('/api/config');
  updateMqttPanel();
}

async function loadNodes() {
  const payload = await apiFetch('/api/nodes');
  const nodes = payload.nodes || [];
  state.trackedNodes = nodes;

  const select = document.getElementById('node-select');
  select.innerHTML = '';

  if (!nodes.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'No tracked nodes';
    select.appendChild(option);
    state.nodeId = null;
    renderMqttTargets();
    return;
  }

  for (const node of nodes) {
    const option = document.createElement('option');
    option.value = node.node_id;
    const suffix = node.is_virtual ? ' [virtual]' : '';
    option.textContent = `${node.long_name || node.label || node.node_id}${suffix} (${node.hex_id || node.node_id})`;
    select.appendChild(option);
  }

  if (state.nodeId && nodes.some((node) => node.node_id === state.nodeId)) {
    select.value = state.nodeId;
  } else {
    state.nodeId = nodes[0].node_id;
    select.value = state.nodeId;
  }

  renderMqttTargets();
}

function updateMqttPanel() {
  const enabled = Boolean(state.config?.mqtt_publish_enabled);
  const meta = document.getElementById('mqtt-meta');
  const status = document.getElementById('mqtt-status');
  const select = document.getElementById('mqtt-targets');
  const summaryButton = document.getElementById('btn-send-mqtt');
  const textButton = document.getElementById('btn-send-mqtt-text');
  const directMeta = document.getElementById('mqtt-direct-meta');
  const textInput = document.getElementById('mqtt-direct-text');
  const channelInput = document.getElementById('mqtt-direct-channel');
  const currentNode = state.nodeDetails;
  const currentLabel = currentNode?.long_name || currentNode?.short_name || state.nodeId || 'No node selected';
  const currentIsMqtt = Boolean(currentNode?.mqtt_direct_possible || currentNode?.virtual_profile?.mqtt_enabled);
  const usesVirtualSender = Boolean(currentNode?.virtual_profile?.mqtt_enabled);
  const canSend = Boolean(enabled || usesVirtualSender);

  status.textContent = '';
  status.className = 'helper';

  if (usesVirtualSender) {
    meta.textContent = `Sender: current virtual node ${currentNode.node_id}`;
  } else if (enabled) {
    meta.textContent = `Downlink sender: ${state.config.mqtt_publish_from_node_id}`;
  } else {
    meta.textContent = 'Missing MQTT publish config: set MQTT_PUBLISH_TOPIC and MQTT_PUBLISH_FROM_NODE_ID.';
  }

  select.disabled = !state.trackedNodes.length;
  summaryButton.disabled = !state.trackedNodes.length || !canSend;
  textButton.disabled = !state.nodeId || !canSend;
  textInput.disabled = !state.nodeId || !canSend;
  channelInput.disabled = !state.nodeId || !canSend;
  textButton.textContent = usesVirtualSender
    ? 'Send custom text from current virtual node'
    : 'Send custom text to current node';
  directMeta.textContent = state.nodeId
    ? `${currentLabel} · MQTT status: ${currentIsMqtt ? 'reported / enabled' : 'not reported'}${usesVirtualSender ? ' · sender = current virtual' : (enabled ? '' : ' · publish config missing')}`
    : 'Select a node first';
}

function renderMqttTargets() {
  const select = document.getElementById('mqtt-targets');
  select.innerHTML = '';

  if (!state.trackedNodes.length) {
    const option = document.createElement('option');
    option.textContent = 'Track nodes first';
    option.disabled = true;
    option.selected = true;
    select.appendChild(option);
    return;
  }

  for (const node of state.trackedNodes) {
    const option = document.createElement('option');
    option.value = node.node_id;
    const suffix = node.is_virtual ? ' [virtual]' : '';
    option.textContent = `${node.long_name || node.label || node.node_id}${suffix} (${node.hex_id || node.node_id})`;
    select.appendChild(option);
  }

  if (state.nodeId) {
    for (const option of select.options) {
      option.selected = option.value !== state.nodeId;
    }
  }
}

async function refreshKnownNodes(force = false) {
  if (state.knownNodes.length && !force) return;
  const payload = await apiFetch('/api/known-nodes?with_location=1&limit=1500');
  state.knownNodes = payload.nodes || [];
  renderKnownNodes();
}

async function toggleKnownNodes() {
  state.showKnownNodes = !state.showKnownNodes;
  const button = document.getElementById('btn-known-nodes');
  button.classList.toggle('active', state.showKnownNodes);

  if (state.showKnownNodes) {
    setStatus('Loading area nodes…');
    try {
      await refreshKnownNodes(true);
      setStatus('ok');
    } catch (err) {
      state.showKnownNodes = false;
      button.classList.remove('active');
      setStatus(err.message, true);
    }
  } else {
    renderKnownNodes();
  }
}

async function loadRangeData() {
  setStatus('Calculating…');
  try {
    const data = await apiFetch(buildRangeUrl());
    renderMap(data);
    renderStats(data);
    renderTable(data);
    setStatus('ok');
  } catch (err) {
    setStatus(err.message, true);
  }
}

async function loadAndRender(options = {}) {
  if (!state.nodeId) {
    renderMap({ estimated_position: null, gateways: [] });
    renderStats({ total_messages: 0, gateways: [] });
    renderTable({ gateways: [] });
    state.nodeDetails = null;
    state.textMessages = [];
    renderNodeDetails(null);
    clearMessageMap();
    renderTextMessages('No tracked nodes.');
    document.getElementById('text-messages-meta').textContent = '';
    setHelperStatus('node-details-status', 'No tracked nodes');
    setHelperStatus('text-messages-status', 'No tracked nodes');
    setStatus('No tracked nodes');
    return;
  }

  const refreshNodeDetails = Boolean(options.refreshNodeDetails);
  const refreshTextMessages = Boolean(options.refreshTextMessages);
  setStatus('Loading…');

  try {
    const [mainResult] = await Promise.all([
      Promise.all([
        apiFetch(buildRangeUrl()),
        apiFetch(`/api/chart-data?window=${state.window}${nodeParam()}`),
      ]),
      loadNodeDetails({ refresh: refreshNodeDetails }),
      loadTextMessages({ refresh: refreshTextMessages }),
    ]);

    const [mainData, chartRaw] = mainResult;

    chartData = chartRaw;
    renderMap(mainData);
    renderStats(mainData);
    renderTable(mainData);
    initChart(chartRaw.hearings || []);

    if (!state.selFrom && chartRaw.time_range) {
      state.selFrom = chartRaw.time_range.min_ts || 0;
      state.selTo = chartRaw.time_range.max_ts || Math.floor(Date.now() / 1000);
    }

    if (state.showKnownNodes) {
      await refreshKnownNodes(true);
    }

    setStatus('ok');
  } catch (err) {
    setStatus(err.message, true);
  }
}

function initSettings() {
  const definitions = [
    ['set-snr-weight', 'val-snr-weight', 'snrWeight', (value) => Number(value).toFixed(1)],
    ['set-min-hearings', 'val-min-hearings', 'minHearings', (value) => value],
    ['set-circle-opacity', 'val-circle-opacity', 'circleOpacity', (value) => Number(value).toFixed(2)],
    ['set-marker-size', 'val-marker-size', 'markerSize', (value) => value],
  ];

  for (const [inputId, valueId, key, formatter] of definitions) {
    const input = document.getElementById(inputId);
    const valueEl = document.getElementById(valueId);
    input.addEventListener('input', () => {
      state.settings[key] = Number(input.value);
      valueEl.textContent = formatter(input.value);
      clearTimeout(input._t);
      input._t = setTimeout(() => loadRangeData(), 400);
    });
  }
}

function openModal() {
  document.getElementById('modal-overlay').style.display = 'flex';
  document.getElementById('modal-search-query').value = '';
  document.getElementById('modal-node-label').value = '';
  document.getElementById('modal-search-meta').textContent = '';
  document.getElementById('modal-error').textContent = '';
  document.getElementById('modal-error').classList.add('hidden');
  document.getElementById('modal-results').innerHTML = '<div style="padding:16px;color:var(--muted);font-size:0.82rem;">Start with a name or node ID.</div>';
  setTimeout(() => document.getElementById('modal-search-query').focus(), 40);
}

function closeModal() {
  document.getElementById('modal-overlay').style.display = 'none';
}

function showModalError(message) {
  const error = document.getElementById('modal-error');
  error.textContent = message;
  error.classList.remove('hidden');
}

function hideModalError() {
  const error = document.getElementById('modal-error');
  error.textContent = '';
  error.classList.add('hidden');
}

function renderSearchResults(nodes) {
  const root = document.getElementById('modal-results');
  root.innerHTML = '';

  if (!nodes.length) {
    root.innerHTML = '<div style="padding:16px;color:var(--muted);font-size:0.82rem;">No nodes found.</div>';
    return;
  }

  for (const node of nodes) {
    const item = document.createElement('div');
    item.className = 'search-item';

    const title = escapeHtml(node.long_name || node.short_name || node.label || node.node_id);
    const position = node.lat != null && node.lon != null
      ? `${node.lat}, ${node.lon}`
      : 'No position data';

    item.innerHTML = `
      <div>
        <div class="search-item-title">${title}</div>
        <div class="search-item-meta">
          ID: ${escapeHtml(node.node_id)}${node.hex_id ? ` (${escapeHtml(node.hex_id)})` : ''}<br>
          ${node.short_name ? `Short: ${escapeHtml(node.short_name)}<br>` : ''}
          ${node.is_virtual ? 'Virtual node<br>' : ''}
          ${escapeHtml(position)}
        </div>
      </div>
      <div class="search-item-actions"></div>
    `;

    const actions = item.querySelector('.search-item-actions');

    if (node.is_tracked) {
      const trackedBadge = document.createElement('span');
      trackedBadge.className = 'badge';
      trackedBadge.textContent = 'Already tracked';
      actions.appendChild(trackedBadge);
    }

    if (node.is_virtual) {
      const virtualBadge = document.createElement('span');
      virtualBadge.className = 'badge';
      virtualBadge.textContent = 'Virtual';
      actions.appendChild(virtualBadge);
    }

    const button = document.createElement('button');
    button.className = 'btn';
    button.textContent = node.is_tracked ? 'Tracked' : 'Track';
    button.disabled = Boolean(node.is_tracked);
    button.addEventListener('click', () => trackNode(node));
    actions.appendChild(button);

    item.addEventListener('dblclick', () => {
      if (node.lat != null && node.lon != null) {
        closeModal();
        map.setView([node.lat, node.lon], 11);
      }
    });

    root.appendChild(item);
  }
}

async function searchModalNodes() {
  const query = document.getElementById('modal-search-query').value.trim();
  if (!query) {
    showModalError('Enter a node ID or name.');
    return;
  }

  hideModalError();

  const button = document.getElementById('modal-search-btn');
  button.disabled = true;
  button.textContent = 'Searching…';

  try {
    const payload = await apiFetch(`/api/node-search?q=${encodeURIComponent(query)}&limit=30`);
    renderSearchResults(payload.nodes || []);
    document.getElementById('modal-search-meta').textContent = `${(payload.nodes || []).length} result(s)`;
  } catch (err) {
    showModalError(err.message);
  } finally {
    button.disabled = false;
    button.textContent = 'Search';
  }
}

async function trackNode(node) {
  hideModalError();

  try {
    const label = document.getElementById('modal-node-label').value.trim();
    const payload = await apiFetch('/api/nodes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        node_id: node.node_id,
        label: label || undefined,
      }),
    });

    closeModal();
    state.nodeId = payload.node_id;
    await loadNodes();
    document.getElementById('node-select').value = payload.node_id;
    await refreshKnownNodes(true);
    await loadAndRender();
  } catch (err) {
    showModalError(err.message);
  }
}

async function sendCurrentSummary() {
  const select = document.getElementById('mqtt-targets');
  const targets = Array.from(select.selectedOptions).map((option) => option.value);
  const status = document.getElementById('mqtt-status');
  const channelRaw = document.getElementById('mqtt-direct-channel').value.trim();
  const usingVirtualSender = Boolean(state.nodeDetails?.virtual_profile?.mqtt_enabled);

  status.textContent = '';
  status.className = 'helper';

  if (!targets.length) {
    status.textContent = 'Select at least one destination node.';
    status.classList.add('error');
    return;
  }

  if (!usingVirtualSender && !state.config?.mqtt_publish_enabled) {
    status.textContent = 'MQTT publish is not configured. Set MQTT_PUBLISH_TOPIC and MQTT_PUBLISH_FROM_NODE_ID.';
    status.classList.add('error');
    return;
  }

  const channel = channelRaw === '' ? undefined : Number.parseInt(channelRaw, 10);
  if (channelRaw !== '' && (!Number.isFinite(channel) || Number.isNaN(channel) || channel < 0)) {
    status.textContent = 'Channel must be an integer >= 0.';
    status.classList.add('error');
    return;
  }

  const button = document.getElementById('btn-send-mqtt');
  button.disabled = true;
  button.textContent = 'Sending…';

  try {
    const payload = await apiFetch('/api/mqtt/send-summary', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source_node_id: state.nodeId,
        targets,
        window: state.window,
        channel,
      }),
    });

    const channelLabel = payload.channel == null ? 'default channel' : `channel ${payload.channel}`;
    if (payload.sender_mode === 'virtual') {
      status.textContent = `Sent from virtual ${payload.source_node_id} to ${payload.count} node(s) on ${channelLabel}: ${payload.message}`;
    } else {
      status.textContent = `Sent to ${payload.count} node(s) on ${channelLabel}: ${payload.message}`;
    }
    status.classList.add('ok');
  } catch (err) {
    status.textContent = err.message;
    status.classList.add('error');
  } finally {
    updateMqttPanel();
    button.textContent = 'Send current summary';
  }
}

async function sendCurrentMqttText() {
  const status = document.getElementById('mqtt-status');
  const button = document.getElementById('btn-send-mqtt-text');
  const textInput = document.getElementById('mqtt-direct-text');
  const channelInput = document.getElementById('mqtt-direct-channel');
  const select = document.getElementById('mqtt-targets');
  const selectedTargets = Array.from(select.selectedOptions).map((option) => option.value);
  const usingVirtualSender = Boolean(state.nodeDetails?.virtual_profile?.mqtt_enabled);

  status.textContent = '';
  status.className = 'helper';

  if (!state.nodeId) {
    status.textContent = 'Select a node first.';
    status.classList.add('error');
    return;
  }

  if (!usingVirtualSender && !state.config?.mqtt_publish_enabled) {
    status.textContent = 'MQTT publish is not configured. Set MQTT_PUBLISH_TOPIC and MQTT_PUBLISH_FROM_NODE_ID.';
    status.classList.add('error');
    return;
  }

  const text = textInput.value.trim();
  if (!text) {
    status.textContent = 'Enter a message first.';
    status.classList.add('error');
    return;
  }

  const channelRaw = channelInput.value.trim();
  const channel = channelRaw === '' ? undefined : Number.parseInt(channelRaw, 10);
  if (channelRaw !== '' && (!Number.isFinite(channel) || Number.isNaN(channel) || channel < 0)) {
    status.textContent = 'Channel must be an integer >= 0.';
    status.classList.add('error');
    return;
  }

  button.disabled = true;
  button.textContent = 'Sending…';

  try {
    const payload = await apiFetch('/api/mqtt/send-text', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source_node_id: usingVirtualSender ? state.nodeId : undefined,
        node_id: usingVirtualSender ? undefined : state.nodeId,
        targets: usingVirtualSender ? selectedTargets : undefined,
        text,
        channel,
      }),
    });

    const channelLabel = usingVirtualSender
      ? (payload.channel == null ? 'default channel' : `channel ${payload.channel}`)
      : (payload.payload?.channel == null ? 'default channel' : `channel ${payload.payload.channel}`);
    if (payload.sender_mode === 'virtual') {
      if (payload.broadcast) {
        status.textContent = `Sent custom MQTT text from virtual ${payload.source_node_id} as broadcast on ${channelLabel}.`;
      } else {
        status.textContent = `Sent custom MQTT text from virtual ${payload.source_node_id} to ${payload.count} node(s) on ${channelLabel}.`;
      }
    } else {
      const targetLabel = state.nodeDetails?.long_name || state.nodeDetails?.short_name || payload.to_node_id;
      status.textContent = `Sent custom MQTT text to ${targetLabel} on ${channelLabel}.`;
    }
    status.classList.add('ok');
    textInput.value = '';
  } catch (err) {
    status.textContent = err.message;
    status.classList.add('error');
  } finally {
    updateMqttPanel();
    button.textContent = usingVirtualSender
      ? 'Send custom text from current virtual node'
      : 'Send custom text to current node';
  }
}

async function loadVirtualNodes() {
  const payload = await apiFetch('/api/virtual-nodes');
  state.virtualNodes = payload.nodes || [];
  renderVirtualExistingOptions();
}

async function ensureVirtualMeta() {
  if (!state.enums.hardware_models.length) {
    state.enums = await apiFetch('/api/meshtastic-enums');
  }

  if (!state.virtualNodes.length) {
    await loadVirtualNodes();
  } else {
    renderVirtualExistingOptions();
  }
}

function renderVirtualExistingOptions() {
  const select = document.getElementById('virtual-existing-select');
  if (!select) return;

  select.innerHTML = '';

  const empty = document.createElement('option');
  empty.value = '';
  empty.textContent = 'New virtual profile';
  select.appendChild(empty);

  for (const node of state.virtualNodes) {
    const option = document.createElement('option');
    option.value = node.node_id;
    option.textContent = `${node.long_name || node.node_id} (${node.hex_id || node.node_id})`;
    select.appendChild(option);
  }
}

function fillSelectWithOptions(selectId, options) {
  const select = document.getElementById(selectId);
  select.innerHTML = '';
  for (const optionData of options) {
    const option = document.createElement('option');
    option.value = optionData.value;
    option.textContent = optionData.label;
    select.appendChild(option);
  }
}

function normalizeTopicPath(value) {
  return String(value || '')
    .split('/')
    .map((segment) => segment.trim())
    .filter(Boolean)
    .join('/');
}

function modemPresetToTopicName(preset) {
  return String(preset || 'LONG_FAST')
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0) + part.slice(1).toLowerCase())
    .join('');
}

function updateVirtualMqttMeta() {
  const meta = document.getElementById('virtual-mqtt-meta');
  if (!meta) return;

  const broker = state.config?.mqtt_broker || 'MQTT broker not configured';
  const root = normalizeTopicPath(document.getElementById('virtual-mqtt-root-topic')?.value || '');
  const channel = (document.getElementById('virtual-mqtt-channel-name')?.value || '').trim();

  meta.textContent = [
    `Broker: ${broker}`,
    root ? `Root: ${root}` : null,
    channel ? `Channel: ${channel}` : null,
  ].filter(Boolean).join(' · ');
}

function clearVirtualMqttStatus() {
  const status = document.getElementById('virtual-mqtt-status');
  status.textContent = '';
  status.className = 'helper';
}

function setVirtualMqttStatus(message, type = '') {
  const status = document.getElementById('virtual-mqtt-status');
  status.textContent = message;
  status.className = 'helper';
  if (type) status.classList.add(type);
}

function applyVirtualMqttDefaults() {
  const region = document.getElementById('virtual-mqtt-region');
  const preset = document.getElementById('virtual-mqtt-modem-preset');
  const channel = document.getElementById('virtual-mqtt-channel-name');
  const root = document.getElementById('virtual-mqtt-root-topic');

  if (!region.value) region.value = 'US';
  if (!preset.value) preset.value = 'LONG_FAST';
  if (!channel.value.trim()) channel.value = modemPresetToTopicName(preset.value);
  if (!root.value.trim()) root.value = `msh/${region.value || 'US'}/2`;
  preset.dataset.previous = preset.value;
  updateVirtualMqttMeta();
}

function clearVirtualStatus() {
  const status = document.getElementById('virtual-status');
  status.textContent = '';
  status.className = 'helper';
}

function setVirtualStatus(message, type = '') {
  const status = document.getElementById('virtual-status');
  status.textContent = message;
  status.className = 'helper';
  if (type) status.classList.add(type);
}

function updateVirtualNodeIdMeta() {
  const input = document.getElementById('virtual-node-id');
  const meta = document.getElementById('virtual-node-id-meta');
  const normalized = normalizeClientNodeId(input.value);
  const currentProfileId = document.getElementById('virtual-existing-select').value || '';

  if (!input.value.trim()) {
    meta.textContent = 'Use decimal or !hex node ID.';
    return;
  }

  if (!normalized) {
    meta.textContent = 'Invalid node ID. Use decimal or !hex in the 32-bit Meshtastic range.';
    return;
  }

  const duplicate = [...state.trackedNodes, ...state.virtualNodes]
    .some((node) => String(node.node_id) === normalized && String(node.node_id) !== String(currentProfileId));

  meta.textContent = `Decimal: ${normalized} · Hex: ${toHexNodeIdString(normalized)}${duplicate ? ' · Already exists in current data' : ''}`;
}

function getRandomUint32() {
  const array = new Uint32Array(1);
  window.crypto.getRandomValues(array);
  return array[0];
}

function generateVirtualNodeId() {
  const takenIds = new Set([
    ...state.trackedNodes.map((node) => String(node.node_id)),
    ...state.knownNodes.map((node) => String(node.node_id)),
    ...state.virtualNodes.map((node) => String(node.node_id)),
  ]);

  for (let attempt = 0; attempt < 256; attempt += 1) {
    const candidate = 1 + (getRandomUint32() % 0xfffffffe);
    const nodeId = String(candidate);
    if (takenIds.has(nodeId)) continue;

    document.getElementById('virtual-node-id').value = nodeId;
    updateVirtualNodeIdMeta();
    return;
  }

  setVirtualStatus('Could not generate a unique node ID. Try again.', 'error');
}

function getVirtualLatLon() {
  const lat = Number.parseFloat(document.getElementById('virtual-lat').value);
  const lon = Number.parseFloat(document.getElementById('virtual-lon').value);

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;

  return { lat, lon };
}

function setVirtualCoordinates(lat, lon, { recenter = true } = {}) {
  document.getElementById('virtual-lat').value = Number(lat).toFixed(6);
  document.getElementById('virtual-lon').value = Number(lon).toFixed(6);
  syncVirtualPickerFromInputs({ recenter });
}

function ensureVirtualPickerMarker(lat, lon, { recenter = true } = {}) {
  if (!virtualPickerMap) return;

  const latLng = [lat, lon];
  if (!virtualPickerMarker) {
    virtualPickerMarker = L.marker(latLng, { draggable: true }).addTo(virtualPickerMap);
    virtualPickerMarker.on('dragend', () => {
      const point = virtualPickerMarker.getLatLng();
      document.getElementById('virtual-lat').value = point.lat.toFixed(6);
      document.getElementById('virtual-lon').value = point.lng.toFixed(6);
    });
  } else {
    virtualPickerMarker.setLatLng(latLng);
  }

  if (recenter) {
    virtualPickerMap.setView(latLng, Math.max(virtualPickerMap.getZoom(), 10));
  }
}

function syncVirtualPickerFromInputs({ recenter = false } = {}) {
  if (!virtualPickerMap) return;

  const point = getVirtualLatLon();
  if (point) {
    ensureVirtualPickerMarker(point.lat, point.lon, { recenter });
    return;
  }

  if (virtualPickerMarker) {
    virtualPickerMap.removeLayer(virtualPickerMarker);
    virtualPickerMarker = null;
  }

  if (recenter) {
    const center = map ? map.getCenter() : { lat: 52.0, lng: 19.0 };
    virtualPickerMap.setView([center.lat, center.lng], 8);
  }
}

function ensureVirtualPickerMap() {
  const center = map ? map.getCenter() : { lat: 52.0, lng: 19.0 };

  if (!virtualPickerMap) {
    virtualPickerMap = L.map('virtual-map', { zoomControl: true }).setView([center.lat, center.lng], 8);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© OpenStreetMap contributors',
      maxZoom: 19,
    }).addTo(virtualPickerMap);

    virtualPickerMap.on('click', (event) => {
      setVirtualCoordinates(event.latlng.lat, event.latlng.lng, { recenter: false });
    });
  }

  setTimeout(() => {
    virtualPickerMap.invalidateSize();
    syncVirtualPickerFromInputs({ recenter: true });
  }, 0);
}

function focusVirtualMapPicker() {
  const mapEl = document.getElementById('virtual-map');
  if (!mapEl) return;

  ensureVirtualPickerMap();
  mapEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
  mapEl.classList.add('focused');
  setTimeout(() => mapEl.classList.remove('focused'), 1400);
}

function createChannelRoleSelect(value) {
  const select = document.createElement('select');
  select.className = 'select channel-role';
  for (const role of state.enums.channel_roles) {
    const option = document.createElement('option');
    option.value = role.value;
    option.textContent = role.label;
    option.selected = role.value === value;
    select.appendChild(option);
  }
  return select;
}

function addVirtualChannelRow(channel = {}) {
  const list = document.getElementById('virtual-channel-list');
  const row = document.createElement('div');
  row.className = 'editor-row';

  const name = document.createElement('input');
  name.className = 'input channel-name';
  name.placeholder = 'Channel name';
  name.value = channel.name || '';

  const role = createChannelRoleSelect(channel.role || 'PRIMARY');

  const psk = document.createElement('input');
  psk.className = 'input channel-psk';
  psk.placeholder = 'PSK / key label';
  psk.value = channel.psk || '';

  const uplinkWrap = document.createElement('label');
  uplinkWrap.className = 'checkline';
  const uplink = document.createElement('input');
  uplink.type = 'checkbox';
  uplink.className = 'channel-uplink';
  uplink.checked = Boolean(channel.uplink_enabled);
  uplinkWrap.appendChild(uplink);
  uplinkWrap.append('Uplink');

  const downlinkWrap = document.createElement('label');
  downlinkWrap.className = 'checkline';
  const downlink = document.createElement('input');
  downlink.type = 'checkbox';
  downlink.className = 'channel-downlink';
  downlink.checked = Boolean(channel.downlink_enabled);
  downlinkWrap.appendChild(downlink);
  downlinkWrap.append('Downlink');

  const summary = document.createElement('input');
  summary.className = 'input';
  summary.disabled = true;
  summary.value = 'Primary / secondary config';

  const remove = document.createElement('button');
  remove.className = 'btn danger';
  remove.textContent = 'Remove';
  remove.addEventListener('click', () => row.remove());

  row.appendChild(name);
  row.appendChild(role);
  row.appendChild(psk);
  row.appendChild(uplinkWrap);
  row.appendChild(downlinkWrap);
  row.appendChild(summary);
  row.appendChild(remove);
  list.appendChild(row);
}

function addObservedNodeRow(node = {}) {
  const list = document.getElementById('virtual-observed-list');
  const row = document.createElement('div');
  row.className = 'editor-row compact';

  const nodeId = document.createElement('input');
  nodeId.className = 'input observed-node-id';
  nodeId.placeholder = 'Node ID / !hex';
  nodeId.value = node.node_id || '';

  const name = document.createElement('input');
  name.className = 'input observed-node-name';
  name.placeholder = 'Name';
  name.value = node.long_name || node.name || '';

  const lat = document.createElement('input');
  lat.className = 'input observed-node-lat';
  lat.type = 'number';
  lat.step = '0.000001';
  lat.placeholder = 'Lat';
  lat.value = node.lat ?? '';

  const lon = document.createElement('input');
  lon.className = 'input observed-node-lon';
  lon.type = 'number';
  lon.step = '0.000001';
  lon.placeholder = 'Lon';
  lon.value = node.lon ?? '';

  const snr = document.createElement('input');
  snr.className = 'input observed-node-snr';
  snr.type = 'number';
  snr.step = '0.1';
  snr.placeholder = 'SNR';
  snr.value = node.snr ?? '';

  const rssi = document.createElement('input');
  rssi.className = 'input observed-node-rssi';
  rssi.type = 'number';
  rssi.step = '1';
  rssi.placeholder = 'RSSI';
  rssi.value = node.rssi ?? '';

  const remove = document.createElement('button');
  remove.className = 'btn danger';
  remove.textContent = 'Remove';
  remove.addEventListener('click', () => row.remove());

  row.appendChild(nodeId);
  row.appendChild(name);
  row.appendChild(lat);
  row.appendChild(lon);
  row.appendChild(snr);
  row.appendChild(rssi);
  row.appendChild(remove);
  list.appendChild(row);
}

function resetVirtualForm() {
  document.getElementById('virtual-existing-select').value = '';
  document.getElementById('virtual-node-id').value = '';
  document.getElementById('virtual-long-name').value = '';
  document.getElementById('virtual-short-name').value = '';
  document.getElementById('virtual-lat').value = '';
  document.getElementById('virtual-lon').value = '';
  document.getElementById('virtual-altitude').value = '';
  document.getElementById('virtual-channel-list').innerHTML = '';
  document.getElementById('virtual-observed-list').innerHTML = '';
  document.getElementById('virtual-mqtt-enabled').checked = false;
  document.getElementById('virtual-mqtt-root-topic').value = '';
  document.getElementById('virtual-mqtt-channel-name').value = '';
  document.getElementById('virtual-mqtt-firmware-version').value = 'Mesh Radar Virtual';
  document.getElementById('virtual-mqtt-position-precision').value = '16';
  document.getElementById('virtual-mqtt-online-nodes').value = '0';
  document.getElementById('virtual-mqtt-interval').value = '900';
  document.getElementById('virtual-mqtt-default-channel').checked = true;
  document.getElementById('virtual-mqtt-report-location').checked = true;
  document.getElementById('virtual-mqtt-target-node').value = '';
  document.getElementById('virtual-mqtt-text').value = '';

  if (state.enums.hardware_models.length) {
    fillSelectWithOptions('virtual-hardware-model', state.enums.hardware_models);
  }

  if (state.enums.device_roles.length) {
    fillSelectWithOptions('virtual-device-role', state.enums.device_roles);
  }

  if (state.enums.region_codes.length) {
    fillSelectWithOptions('virtual-mqtt-region', state.enums.region_codes);
    document.getElementById('virtual-mqtt-region').value = 'US';
  }

  if (state.enums.modem_presets.length) {
    fillSelectWithOptions('virtual-mqtt-modem-preset', state.enums.modem_presets);
    document.getElementById('virtual-mqtt-modem-preset').value = 'LONG_FAST';
  }

  addVirtualChannelRow({
    name: 'Primary',
    role: 'PRIMARY',
    uplink_enabled: true,
    downlink_enabled: true,
  });
  addObservedNodeRow();
  applyVirtualMqttDefaults();
  updateVirtualNodeIdMeta();
  syncVirtualPickerFromInputs({ recenter: true });
  clearVirtualStatus();
  clearVirtualMqttStatus();
}

function fillVirtualForm(node) {
  document.getElementById('virtual-existing-select').value = node.node_id;
  document.getElementById('virtual-node-id').value = node.node_id;
  document.getElementById('virtual-long-name').value = node.long_name || '';
  document.getElementById('virtual-short-name').value = node.short_name || '';
  document.getElementById('virtual-lat').value = node.lat ?? '';
  document.getElementById('virtual-lon').value = node.lon ?? '';
  document.getElementById('virtual-altitude').value = node.altitude ?? '';

  fillSelectWithOptions('virtual-hardware-model', state.enums.hardware_models);
  fillSelectWithOptions('virtual-device-role', state.enums.device_roles);
  document.getElementById('virtual-hardware-model').value = node.hardware_model;
  document.getElementById('virtual-device-role').value = node.device_role;

  fillSelectWithOptions('virtual-mqtt-region', state.enums.region_codes);
  fillSelectWithOptions('virtual-mqtt-modem-preset', state.enums.modem_presets);
  document.getElementById('virtual-mqtt-enabled').checked = Boolean(node.mqtt_enabled);
  document.getElementById('virtual-mqtt-region').value = node.mqtt_region_code || 'US';
  document.getElementById('virtual-mqtt-modem-preset').value = node.mqtt_modem_preset || 'LONG_FAST';
  document.getElementById('virtual-mqtt-root-topic').value = node.mqtt_root_topic || '';
  document.getElementById('virtual-mqtt-channel-name').value = node.mqtt_channel_name || '';
  document.getElementById('virtual-mqtt-firmware-version').value = node.mqtt_firmware_version || 'Mesh Radar Virtual';
  document.getElementById('virtual-mqtt-position-precision').value = node.mqtt_position_precision ?? 16;
  document.getElementById('virtual-mqtt-online-nodes').value = node.mqtt_online_local_nodes ?? (node.observed_nodes?.length || 0);
  document.getElementById('virtual-mqtt-interval').value = node.mqtt_broadcast_interval_seconds ?? 900;
  document.getElementById('virtual-mqtt-default-channel').checked = node.mqtt_has_default_channel !== false;
  document.getElementById('virtual-mqtt-report-location').checked = node.mqtt_report_location !== false;

  document.getElementById('virtual-channel-list').innerHTML = '';
  document.getElementById('virtual-observed-list').innerHTML = '';

  const channels = node.channels?.length ? node.channels : [{
    name: 'Primary',
    role: 'PRIMARY',
    uplink_enabled: true,
    downlink_enabled: true,
  }];
  const observedNodes = node.observed_nodes?.length ? node.observed_nodes : [{}];

  for (const channel of channels) addVirtualChannelRow(channel);
  for (const observed of observedNodes) addObservedNodeRow(observed);
  applyVirtualMqttDefaults();
  updateVirtualNodeIdMeta();
  syncVirtualPickerFromInputs({ recenter: true });
  clearVirtualStatus();
  clearVirtualMqttStatus();
}

async function openVirtualModal() {
  document.getElementById('virtual-modal-overlay').style.display = 'flex';
  setVirtualStatus('Loading Meshtastic lists…');

  try {
    await ensureVirtualMeta();
    fillSelectWithOptions('virtual-hardware-model', state.enums.hardware_models);
    fillSelectWithOptions('virtual-device-role', state.enums.device_roles);
    fillSelectWithOptions('virtual-mqtt-region', state.enums.region_codes);
    fillSelectWithOptions('virtual-mqtt-modem-preset', state.enums.modem_presets);

    const currentVirtual = state.virtualNodes.find((node) => node.node_id === state.nodeId);
    if (currentVirtual) fillVirtualForm(currentVirtual);
    else resetVirtualForm();

    ensureVirtualPickerMap();
    updateVirtualMqttMeta();
    clearVirtualStatus();
  } catch (err) {
    setVirtualStatus(err.message, 'error');
  }
}

function closeVirtualModal() {
  document.getElementById('virtual-modal-overlay').style.display = 'none';
}

function readVirtualForm() {
  const channels = Array.from(document.querySelectorAll('#virtual-channel-list .editor-row')).map((row) => ({
    name: row.querySelector('.channel-name').value.trim(),
    role: row.querySelector('.channel-role').value,
    psk: row.querySelector('.channel-psk').value.trim(),
    uplink_enabled: row.querySelector('.channel-uplink').checked,
    downlink_enabled: row.querySelector('.channel-downlink').checked,
  }));

  const observedNodes = Array.from(document.querySelectorAll('#virtual-observed-list .editor-row')).map((row) => ({
    node_id: row.querySelector('.observed-node-id').value.trim(),
    name: row.querySelector('.observed-node-name').value.trim(),
    lat: row.querySelector('.observed-node-lat').value,
    lon: row.querySelector('.observed-node-lon').value,
    snr: row.querySelector('.observed-node-snr').value,
    rssi: row.querySelector('.observed-node-rssi').value,
  }));

  return {
    node_id: document.getElementById('virtual-node-id').value.trim(),
    long_name: document.getElementById('virtual-long-name').value.trim(),
    short_name: document.getElementById('virtual-short-name').value.trim(),
    hardware_model: document.getElementById('virtual-hardware-model').value,
    device_role: document.getElementById('virtual-device-role').value,
    lat: document.getElementById('virtual-lat').value,
    lon: document.getElementById('virtual-lon').value,
    altitude: document.getElementById('virtual-altitude').value,
    mqtt_enabled: document.getElementById('virtual-mqtt-enabled').checked,
    mqtt_root_topic: normalizeTopicPath(document.getElementById('virtual-mqtt-root-topic').value),
    mqtt_channel_name: document.getElementById('virtual-mqtt-channel-name').value.trim(),
    mqtt_region_code: document.getElementById('virtual-mqtt-region').value,
    mqtt_modem_preset: document.getElementById('virtual-mqtt-modem-preset').value,
    mqtt_firmware_version: document.getElementById('virtual-mqtt-firmware-version').value.trim(),
    mqtt_has_default_channel: document.getElementById('virtual-mqtt-default-channel').checked,
    mqtt_report_location: document.getElementById('virtual-mqtt-report-location').checked,
    mqtt_position_precision: document.getElementById('virtual-mqtt-position-precision').value,
    mqtt_online_local_nodes: document.getElementById('virtual-mqtt-online-nodes').value,
    mqtt_broadcast_interval_seconds: document.getElementById('virtual-mqtt-interval').value,
    channels,
    observed_nodes: observedNodes,
  };
}

async function saveVirtualNodeProfile() {
  const button = document.getElementById('virtual-save-btn');
  button.disabled = true;
  button.textContent = 'Saving…';
  clearVirtualStatus();

  try {
    const payload = await apiFetch('/api/virtual-nodes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(readVirtualForm()),
    });

    await loadVirtualNodes();
    await loadNodes();
    await refreshKnownNodes(true);

    state.nodeId = payload.node.node_id;
    document.getElementById('node-select').value = payload.node.node_id;
    closeVirtualModal();
    await loadAndRender();
  } catch (err) {
    setVirtualStatus(err.message, 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'Save virtual node';
  }
}

async function loadSelectedVirtualProfile() {
  const nodeId = document.getElementById('virtual-existing-select').value;
  if (!nodeId) {
    resetVirtualForm();
    return;
  }

  const node = state.virtualNodes.find((item) => item.node_id === nodeId);
  if (node) fillVirtualForm(node);
}

async function deleteSelectedVirtualProfile() {
  const nodeId = document.getElementById('virtual-node-id').value.trim();
  if (!nodeId) {
    setVirtualStatus('Load or enter a virtual node first.', 'error');
    return;
  }

  if (!window.confirm(`Delete virtual node ${nodeId}?`)) return;

  try {
    await apiFetch(`/api/virtual-nodes/${encodeURIComponent(nodeId)}`, { method: 'DELETE' });
    await loadVirtualNodes();
    await loadNodes();
    await refreshKnownNodes(true);
    closeVirtualModal();
    await loadAndRender();
  } catch (err) {
    setVirtualStatus(err.message, 'error');
  }
}

function getSavedVirtualNodeId() {
  const nodeId = normalizeClientNodeId(document.getElementById('virtual-node-id').value.trim());
  if (!nodeId) return null;
  return state.virtualNodes.some((node) => String(node.node_id) === nodeId) ? nodeId : null;
}

async function publishVirtualMqttIdentity() {
  const nodeId = getSavedVirtualNodeId();
  if (!nodeId) {
    setVirtualMqttStatus('Save the virtual node first, then publish MQTT identity.', 'error');
    return;
  }

  clearVirtualMqttStatus();
  const button = document.getElementById('virtual-mqtt-announce-btn');
  button.disabled = true;
  button.textContent = 'Publishing…';

  try {
    const payload = await apiFetch(`/api/virtual-nodes/${encodeURIComponent(nodeId)}/mqtt/announce`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        types: ['nodeinfo', 'position', 'mapreport'],
      }),
    });

    setVirtualMqttStatus(`Published ${payload.count} MQTT packet type(s) for ${nodeId}.`, 'ok');
  } catch (err) {
    setVirtualMqttStatus(err.message, 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'Publish identity now';
  }
}

async function sendVirtualMqttText() {
  const nodeId = getSavedVirtualNodeId();
  if (!nodeId) {
    setVirtualMqttStatus('Save the virtual node first, then send MQTT text.', 'error');
    return;
  }

  const text = document.getElementById('virtual-mqtt-text').value.trim();
  if (!text) {
    setVirtualMqttStatus('Enter a text message first.', 'error');
    return;
  }

  const targetRaw = document.getElementById('virtual-mqtt-target-node').value.trim();
  const targetNodeId = targetRaw ? normalizeClientNodeId(targetRaw) : null;
  if (targetRaw && !targetNodeId) {
    setVirtualMqttStatus('Destination node ID is invalid.', 'error');
    return;
  }

  clearVirtualMqttStatus();
  const button = document.getElementById('virtual-mqtt-send-btn');
  button.disabled = true;
  button.textContent = 'Sending…';

  try {
    const payload = await apiFetch(`/api/virtual-nodes/${encodeURIComponent(nodeId)}/mqtt/text`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        to_node_id: targetNodeId || undefined,
      }),
    });

    const targetLabel = payload.to_node_id ? `to ${payload.to_node_id}` : 'to broadcast';
    setVirtualMqttStatus(`Sent MQTT text ${targetLabel}.`, 'ok');
  } catch (err) {
    setVirtualMqttStatus(err.message, 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'Send MQTT text';
  }
}

function fmtTime(unixSec) {
  if (!unixSec) return '—';
  return new Date(unixSec * 1000).toLocaleString('en-GB', { hour12: false });
}

function fmtTimeShort(unixSec) {
  if (!unixSec) return '—';
  const date = new Date(unixSec * 1000);
  return `${date.toLocaleDateString('en-GB')} ${date.toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })}`;
}

function setStatus(message, isError = false) {
  const el = document.getElementById('status');
  el.textContent = message === 'ok'
    ? `Updated ${new Date().toLocaleTimeString('en-GB')}`
    : message;
  el.className = isError ? 'err' : (message === 'ok' ? 'ok' : '');
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function normalizeClientNodeId(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;

  let parsed = null;
  if (raw.startsWith('!')) {
    parsed = Number.parseInt(raw.slice(1), 16);
  } else {
    parsed = Number.parseInt(raw, 10);
  }

  if (!Number.isFinite(parsed) || Number.isNaN(parsed) || parsed <= 0 || parsed >= 0xffffffff) {
    return null;
  }

  return String(parsed);
}

function toHexNodeIdString(value) {
  const normalized = normalizeClientNodeId(value);
  if (!normalized) return null;
  return `!${Number(normalized).toString(16)}`;
}

document.addEventListener('DOMContentLoaded', async () => {
  initMap();
  initSettings();

  try {
    await loadConfig();
    await loadNodes();
    await refreshKnownNodes(true);
  } catch (err) {
    setStatus(err.message, true);
  }

  document.getElementById('node-select').addEventListener('change', (event) => {
    state.nodeId = event.target.value || null;
    state.selFrom = null;
    state.selTo = null;
    state.selectedMessageKey = null;
    document.getElementById('sel-overlay').style.display = 'none';
    document.getElementById('btn-clear-range').style.display = 'none';
    document.getElementById('range-info').textContent = '';
    clearMessageMap();
    renderMqttTargets();
    loadAndRender({ refreshNodeDetails: true, refreshTextMessages: true });
  });

  document.getElementById('btn-add-node').addEventListener('click', openModal);
  document.getElementById('btn-virtual-node').addEventListener('click', openVirtualModal);

  document.getElementById('modal-cancel').addEventListener('click', closeModal);
  document.getElementById('modal-overlay').addEventListener('click', (event) => {
    if (event.target === document.getElementById('modal-overlay')) {
      closeModal();
    }
  });
  document.getElementById('modal-search-btn').addEventListener('click', searchModalNodes);
  document.getElementById('modal-search-query').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') searchModalNodes();
  });

  document.getElementById('virtual-close').addEventListener('click', closeVirtualModal);
  document.getElementById('virtual-modal-overlay').addEventListener('click', (event) => {
    if (event.target === document.getElementById('virtual-modal-overlay')) {
      closeVirtualModal();
    }
  });
  document.getElementById('virtual-generate-id').addEventListener('click', generateVirtualNodeId);
  document.getElementById('virtual-load-btn').addEventListener('click', loadSelectedVirtualProfile);
  document.getElementById('virtual-reset-btn').addEventListener('click', resetVirtualForm);
  document.getElementById('virtual-save-btn').addEventListener('click', saveVirtualNodeProfile);
  document.getElementById('virtual-delete-btn').addEventListener('click', deleteSelectedVirtualProfile);
  document.getElementById('virtual-add-channel').addEventListener('click', () => addVirtualChannelRow());
  document.getElementById('virtual-add-observed').addEventListener('click', () => addObservedNodeRow());
  document.getElementById('virtual-pick-on-map').addEventListener('click', focusVirtualMapPicker);
  document.getElementById('virtual-mqtt-announce-btn').addEventListener('click', publishVirtualMqttIdentity);
  document.getElementById('virtual-mqtt-send-btn').addEventListener('click', sendVirtualMqttText);
  document.getElementById('virtual-use-main-center').addEventListener('click', () => {
    const center = map ? map.getCenter() : { lat: 52.0, lng: 19.0 };
    setVirtualCoordinates(center.lat, center.lng);
  });
  document.getElementById('virtual-node-id').addEventListener('input', updateVirtualNodeIdMeta);
  document.getElementById('virtual-lat').addEventListener('input', () => syncVirtualPickerFromInputs({ recenter: false }));
  document.getElementById('virtual-lon').addEventListener('input', () => syncVirtualPickerFromInputs({ recenter: false }));
  document.getElementById('virtual-mqtt-root-topic').addEventListener('input', updateVirtualMqttMeta);
  document.getElementById('virtual-mqtt-channel-name').addEventListener('input', updateVirtualMqttMeta);
  document.getElementById('virtual-mqtt-region').addEventListener('change', () => {
    const root = document.getElementById('virtual-mqtt-root-topic');
    if (!root.value.trim() || root.value.trim().match(/^msh\/[^/]+\/2$/)) {
      root.value = `msh/${document.getElementById('virtual-mqtt-region').value}/2`;
    }
    updateVirtualMqttMeta();
  });
  document.getElementById('virtual-mqtt-modem-preset').addEventListener('change', () => {
    const channel = document.getElementById('virtual-mqtt-channel-name');
    if (!channel.value.trim() || channel.value.trim() === modemPresetToTopicName(document.getElementById('virtual-mqtt-modem-preset').dataset.previous || 'LONG_FAST')) {
      channel.value = modemPresetToTopicName(document.getElementById('virtual-mqtt-modem-preset').value);
    }
    document.getElementById('virtual-mqtt-modem-preset').dataset.previous = document.getElementById('virtual-mqtt-modem-preset').value;
    updateVirtualMqttMeta();
  });

  document.querySelectorAll('.btn[data-window]').forEach((button) => {
    button.addEventListener('click', () => {
      state.window = button.dataset.window;
      state.selFrom = null;
      state.selTo = null;
      document.getElementById('btn-clear-range').style.display = 'none';
      document.getElementById('range-info').textContent = '';
      document.getElementById('sel-overlay').style.display = 'none';
      document.querySelectorAll('.btn[data-window]').forEach((btn) => {
        btn.classList.toggle('active', btn === button);
      });
      loadAndRender();
    });
  });

  document.getElementById('btn-refresh').addEventListener('click', () => loadAndRender({ refreshNodeDetails: true, refreshTextMessages: true }));
  document.getElementById('btn-settings').addEventListener('click', () => {
    document.getElementById('settings-panel').classList.toggle('open');
  });
  document.getElementById('btn-clear-range').addEventListener('click', clearSelection);
  document.getElementById('btn-known-nodes').addEventListener('click', toggleKnownNodes);
  document.getElementById('btn-send-mqtt').addEventListener('click', sendCurrentSummary);
  document.getElementById('btn-send-mqtt-text').addEventListener('click', sendCurrentMqttText);
  document.getElementById('btn-refresh-node-details').addEventListener('click', () => loadNodeDetails({ refresh: true }));
  document.getElementById('btn-refresh-text-messages').addEventListener('click', () => loadTextMessages({ refresh: true }));
  document.getElementById('btn-clear-message-map').addEventListener('click', () => {
    clearMessageMap();
    setHelperStatus('text-messages-status', 'Map overlay cleared');
  });

  window.addEventListener('resize', () => {
    if (chartData && chart) {
      const wrap = document.getElementById('chart-wrap');
      const canvas = document.getElementById('timeline-chart');
      canvas.width = wrap.clientWidth;
      canvas.height = wrap.clientHeight;
      chart.resize();
    }
    if (state.showKnownNodes) renderKnownNodes();
  });

  await loadAndRender({ refreshNodeDetails: true, refreshTextMessages: true });

  refreshTimer = setInterval(() => {
    if (!state.selFrom) loadAndRender();
  }, REFRESH_MS);
});
