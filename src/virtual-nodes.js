const {
  addTrackedNode,
  getVirtualNode,
  getVirtualNodes,
  removeTrackedNode,
  removeVirtualNode,
  replaceVirtualHearings,
  upsertNode,
  upsertVirtualNode,
} = require('./store');
const { getMeshtasticEnums } = require('./meshtastic-schema');
const { normalizeCoordinate, normalizeNodeId, toHexNodeId } = require('./node-utils');

function parseNumber(value) {
  if (value === '' || value == null) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function parseVirtualNodeRow(row) {
  if (!row) return null;

  return {
    ...row,
    channels: JSON.parse(row.channels_json || '[]'),
    observed_nodes: JSON.parse(row.observed_nodes_json || '[]'),
    is_virtual: true,
  };
}

async function validateEnums({ hardwareModel, deviceRole, channels }) {
  const enums = await getMeshtasticEnums();
  const hardwareSet = new Set(enums.hardware_models.map((entry) => entry.value));
  const roleSet = new Set(enums.device_roles.map((entry) => entry.value));
  const channelRoleSet = new Set(enums.channel_roles.map((entry) => entry.value));

  if (!hardwareSet.has(hardwareModel)) {
    throw new Error('Invalid Meshtastic hardware model');
  }

  if (!roleSet.has(deviceRole)) {
    throw new Error('Invalid Meshtastic device role');
  }

  for (const channel of channels) {
    if (!channelRoleSet.has(channel.role)) {
      throw new Error(`Invalid channel role: ${channel.role}`);
    }
  }
}

function normalizeChannels(channels) {
  if (!Array.isArray(channels)) return [];

  return channels.map((channel, index) => ({
    index,
    name: String(channel?.name || '').trim() || `Channel ${index + 1}`,
    role: String(channel?.role || 'PRIMARY').trim(),
    uplink_enabled: Boolean(channel?.uplink_enabled),
    downlink_enabled: Boolean(channel?.downlink_enabled),
    psk: String(channel?.psk || '').trim() || null,
  }));
}

function normalizeObservedNodes(nodes) {
  if (!Array.isArray(nodes)) return [];

  return nodes
    .map((node, index) => {
      const nodeId = normalizeNodeId(node?.node_id);
      if (!nodeId) return null;

      return {
        node_id: nodeId,
        long_name: String(node?.long_name || node?.name || '').trim() || null,
        short_name: String(node?.short_name || '').trim() || null,
        lat: normalizeCoordinate(node?.lat),
        lon: normalizeCoordinate(node?.lon),
        snr: parseNumber(node?.snr),
        rssi: parseNumber(node?.rssi),
        timestamp: parseInt(node?.timestamp || `${Math.floor(Date.now() / 1000)}`, 10),
        order: index,
      };
    })
    .filter(Boolean);
}

async function saveVirtualNode(payload) {
  const nodeId = normalizeNodeId(payload?.node_id);
  if (!nodeId) throw new Error('Valid virtual node ID is required');

  const hardwareModel = String(payload?.hardware_model || '').trim();
  const deviceRole = String(payload?.device_role || '').trim();
  const channels = normalizeChannels(payload?.channels);
  const observedNodes = normalizeObservedNodes(payload?.observed_nodes);

  await validateEnums({ hardwareModel, deviceRole, channels });

  const now = Math.floor(Date.now() / 1000);
  const existing = getVirtualNode(nodeId);
  const longName = String(payload?.long_name || '').trim() || `Virtual ${nodeId}`;
  const shortName = String(payload?.short_name || '').trim() || null;
  const lat = normalizeCoordinate(payload?.lat);
  const lon = normalizeCoordinate(payload?.lon);
  const altitude = parseNumber(payload?.altitude);

  upsertVirtualNode({
    node_id: nodeId,
    long_name: longName,
    short_name: shortName,
    hex_id: toHexNodeId(nodeId),
    hardware_model: hardwareModel,
    device_role: deviceRole,
    lat,
    lon,
    altitude,
    channels_json: JSON.stringify(channels),
    observed_nodes_json: JSON.stringify(observedNodes),
    created_at: existing?.created_at || now,
    updated_at: now,
  });

  upsertNode({
    node_id: nodeId,
    long_name: longName,
    short_name: shortName,
    lat,
    lon,
    altitude,
    last_heard: now,
    cached_at: now,
  });

  addTrackedNode({
    node_id: nodeId,
    label: longName,
    hex_id: toHexNodeId(nodeId),
  });

  for (const observed of observedNodes) {
    upsertNode({
      node_id: observed.node_id,
      long_name: observed.long_name,
      short_name: observed.short_name,
      lat: observed.lat,
      lon: observed.lon,
      altitude: null,
      last_heard: observed.timestamp,
      cached_at: now,
    });
  }

  replaceVirtualHearings(nodeId, observedNodes.map((observed) => ({
    tracked_node_id: nodeId,
    message_id: `virtual:${nodeId}:${observed.node_id}:${observed.order}`,
    gateway_id: observed.node_id,
    timestamp: observed.timestamp,
    gateway_lat: observed.lat,
    gateway_lon: observed.lon,
    gateway_name: observed.long_name || observed.short_name || observed.node_id,
    snr: observed.snr,
    rssi: observed.rssi,
    source: 'virtual',
  })));

  return getVirtualNodeProfile(nodeId);
}

function getVirtualNodeProfile(nodeId) {
  return parseVirtualNodeRow(getVirtualNode(nodeId));
}

function listVirtualNodes() {
  return getVirtualNodes().map(parseVirtualNodeRow).filter(Boolean);
}

function deleteVirtualNode(nodeId) {
  const normalizedId = normalizeNodeId(nodeId);
  if (!normalizedId) {
    throw new Error('Invalid node ID');
  }

  removeVirtualNode(normalizedId);
  removeTrackedNode(normalizedId);
  replaceVirtualHearings(normalizedId, []);
}

module.exports = {
  deleteVirtualNode,
  getVirtualNodeProfile,
  listVirtualNodes,
  saveVirtualNode,
};
