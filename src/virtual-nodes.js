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
    mqtt_enabled: Boolean(row.mqtt_enabled),
    mqtt_has_default_channel: Boolean(row.mqtt_has_default_channel),
    mqtt_report_location: Boolean(row.mqtt_report_location),
    mqtt_position_precision: row.mqtt_position_precision == null ? null : Number(row.mqtt_position_precision),
    mqtt_online_local_nodes: row.mqtt_online_local_nodes == null ? null : Number(row.mqtt_online_local_nodes),
    mqtt_broadcast_interval_seconds: row.mqtt_broadcast_interval_seconds == null ? null : Number(row.mqtt_broadcast_interval_seconds),
    is_virtual: true,
  };
}

async function validateEnums({ hardwareModel, deviceRole, regionCode, modemPreset, channels }) {
  const enums = await getMeshtasticEnums();
  const hardwareSet = new Set(enums.hardware_models.map((entry) => entry.value));
  const roleSet = new Set(enums.device_roles.map((entry) => entry.value));
  const regionSet = new Set(enums.region_codes.map((entry) => entry.value));
  const presetSet = new Set(enums.modem_presets.map((entry) => entry.value));
  const channelRoleSet = new Set(enums.channel_roles.map((entry) => entry.value));

  if (!hardwareSet.has(hardwareModel)) {
    throw new Error('Invalid Meshtastic hardware model');
  }

  if (!roleSet.has(deviceRole)) {
    throw new Error('Invalid Meshtastic device role');
  }

  if (!regionSet.has(regionCode)) {
    throw new Error('Invalid Meshtastic region code');
  }

  if (!presetSet.has(modemPreset)) {
    throw new Error('Invalid Meshtastic modem preset');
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

function parseIntegerInRange(value, { min = null, max = null, defaultValue = null } = {}) {
  if (value === '' || value == null) return defaultValue;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || Number.isNaN(parsed)) return defaultValue;
  if (min != null && parsed < min) return defaultValue;
  if (max != null && parsed > max) return defaultValue;
  return parsed;
}

function normalizeTopicPath(value) {
  return String(value || '')
    .split('/')
    .map((segment) => segment.trim())
    .filter(Boolean)
    .join('/');
}

function sanitizeTopicSegment(value) {
  const sanitized = String(value || '')
    .trim()
    .replaceAll('/', '-')
    .replaceAll('#', '')
    .replaceAll('+', '')
    .replace(/\s+/g, '');
  return sanitized || null;
}

function modemPresetToTopicName(modemPreset) {
  return String(modemPreset || 'LONG_FAST')
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0) + part.slice(1).toLowerCase())
    .join('');
}

function defaultChannelTopicName(channels, modemPreset) {
  const primary = channels.find((channel) => channel.role === 'PRIMARY') || channels[0];
  const fromChannel = sanitizeTopicSegment(primary?.name);
  return fromChannel || modemPresetToTopicName(modemPreset);
}

function defaultRootTopic(regionCode) {
  return normalizeTopicPath(`msh/${String(regionCode || 'US').trim() || 'US'}/2`);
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
  const mqttRegionCode = String(payload?.mqtt_region_code || 'US').trim() || 'US';
  const mqttModemPreset = String(payload?.mqtt_modem_preset || 'LONG_FAST').trim() || 'LONG_FAST';

  await validateEnums({
    hardwareModel,
    deviceRole,
    regionCode: mqttRegionCode,
    modemPreset: mqttModemPreset,
    channels,
  });

  const now = Math.floor(Date.now() / 1000);
  const existing = getVirtualNode(nodeId);
  const longName = String(payload?.long_name || '').trim() || `Virtual ${nodeId}`;
  const shortName = String(payload?.short_name || '').trim() || null;
  const lat = normalizeCoordinate(payload?.lat);
  const lon = normalizeCoordinate(payload?.lon);
  const altitude = parseNumber(payload?.altitude);
  const mqttEnabled = Boolean(payload?.mqtt_enabled);
  const mqttChannelName = sanitizeTopicSegment(payload?.mqtt_channel_name)
    || defaultChannelTopicName(channels, mqttModemPreset);
  const mqttRootTopic = normalizeTopicPath(payload?.mqtt_root_topic)
    || defaultRootTopic(mqttRegionCode);
  const mqttFirmwareVersion = String(payload?.mqtt_firmware_version || '').trim() || 'Mesh Radar Virtual';
  const mqttHasDefaultChannel = payload?.mqtt_has_default_channel !== false;
  const mqttReportLocation = payload?.mqtt_report_location !== false;
  const mqttPositionPrecision = parseIntegerInRange(payload?.mqtt_position_precision, {
    min: 1,
    max: 32,
    defaultValue: 16,
  });
  const mqttOnlineLocalNodes = parseIntegerInRange(payload?.mqtt_online_local_nodes, {
    min: 0,
    max: 100000,
    defaultValue: observedNodes.length,
  });
  const mqttBroadcastIntervalSeconds = parseIntegerInRange(payload?.mqtt_broadcast_interval_seconds, {
    min: 30,
    max: 86400,
    defaultValue: 900,
  });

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
    mqtt_enabled: mqttEnabled ? 1 : 0,
    mqtt_root_topic: mqttRootTopic,
    mqtt_channel_name: mqttChannelName,
    mqtt_region_code: mqttRegionCode,
    mqtt_modem_preset: mqttModemPreset,
    mqtt_firmware_version: mqttFirmwareVersion,
    mqtt_has_default_channel: mqttHasDefaultChannel ? 1 : 0,
    mqtt_report_location: mqttReportLocation ? 1 : 0,
    mqtt_position_precision: mqttPositionPrecision,
    mqtt_online_local_nodes: mqttOnlineLocalNodes,
    mqtt_broadcast_interval_seconds: mqttBroadcastIntervalSeconds,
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
