require('dotenv').config();
const mqtt = require('mqtt');
const protobuf = require('protobufjs');

const { getMeshtasticEnums } = require('./meshtastic-schema');
const { normalizeNodeId, toHexNodeId } = require('./node-utils');

const MQTT_BROKER = process.env.MQTT_BROKER || 'mqtt://mqtt.meshtastic.org';
const MQTT_USERNAME = process.env.MQTT_USERNAME || '';
const MQTT_PASSWORD = process.env.MQTT_PASSWORD || '';
const MQTT_BROADCAST_NODE = 0xffffffff;
const DEFAULT_ANNOUNCE_TYPES = ['nodeinfo', 'position', 'mapreport'];
const MAX_TEXT_BYTES = 228;

const PROTO_DEF = `
syntax = "proto3";
package meshtastic;

message ServiceEnvelope {
  MeshPacket packet = 1;
  string channel_id = 2;
  string gateway_id = 3;
}

message Data {
  uint32 portnum = 1;
  bytes payload = 2;
  bool want_response = 3;
  fixed32 dest = 4;
  fixed32 source = 5;
  fixed32 request_id = 6;
  fixed32 reply_id = 7;
  fixed32 emoji = 8;
}

message MeshPacket {
  fixed32 from = 1;
  fixed32 to = 2;
  uint32 channel = 3;

  oneof payload_variant {
    Data decoded = 4;
    bytes encrypted = 5;
  }

  fixed32 id = 6;
  fixed32 rx_time = 7;
  float rx_snr = 8;
  uint32 hop_limit = 9;
  bool want_ack = 10;
  int32 priority = 11;
  int32 rx_rssi = 12;
  bool via_mqtt = 14;
  uint32 hop_start = 15;
}

message User {
  string id = 1;
  string long_name = 2;
  string short_name = 3;
  bytes macaddr = 4;
  uint32 hw_model = 5;
  bool is_licensed = 6;
  uint32 role = 7;
  bytes public_key = 8;
}

message Position {
  sfixed32 latitude_i = 1;
  sfixed32 longitude_i = 2;
  int32 altitude = 3;
  fixed32 time = 4;
  uint32 location_source = 5;
  uint32 altitude_source = 6;
  fixed32 timestamp = 7;
  uint32 precision_bits = 23;
}

message MapReport {
  string long_name = 1;
  string short_name = 2;
  uint32 role = 3;
  uint32 hw_model = 4;
  string firmware_version = 5;
  uint32 region = 6;
  uint32 modem_preset = 7;
  bool has_default_channel = 8;
  sfixed32 latitude_i = 9;
  sfixed32 longitude_i = 10;
  int32 altitude = 11;
  uint32 position_precision = 12;
  uint32 num_online_local_nodes = 13;
  bool has_opted_report_location = 14;
}
`;

const protoRoot = protobuf.parse(PROTO_DEF).root;
const ServiceEnvelope = protoRoot.lookupType('meshtastic.ServiceEnvelope');
const User = protoRoot.lookupType('meshtastic.User');
const Position = protoRoot.lookupType('meshtastic.Position');
const MapReport = protoRoot.lookupType('meshtastic.MapReport');

const PORTNUM = {
  TEXT_MESSAGE_APP: 1,
  POSITION_APP: 3,
  NODEINFO_APP: 4,
  MAP_REPORT_APP: 73,
};

const PRIORITY = {
  BACKGROUND: 10,
  DEFAULT: 64,
};

const sessions = new Map();

function normalizeTopicPath(value) {
  return String(value || '')
    .split('/')
    .map((segment) => segment.trim())
    .filter(Boolean)
    .join('/');
}

function sanitizeTopicSegment(value, fallback = 'LongFast') {
  const normalized = String(value || '')
    .trim()
    .replaceAll('/', '-')
    .replaceAll('#', '')
    .replaceAll('+', '')
    .replace(/\s+/g, '');
  return normalized || fallback;
}

function toNodeNumber(value) {
  const normalized = normalizeNodeId(value);
  if (!normalized) return null;
  const parsed = Number.parseInt(normalized, 10);
  return Number.isFinite(parsed) ? parsed >>> 0 : null;
}

function toHexNodeIdSafe(value) {
  return String(toHexNodeId(value) || '').trim() || null;
}

function fixedPosition(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.round(number * 1e7);
}

function integerValue(value, fallback = 0) {
  if (value == null || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function enumNumber(options, value, fallback = 0) {
  const match = (options || []).find((entry) => entry.value === value);
  if (match) {
    const parsed = Number.parseInt(String(match.number), 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return integerValue(value, fallback);
}

function currentTimestamp() {
  return Math.floor(Date.now() / 1000);
}

function nextPacketId() {
  return Math.floor(Math.random() * 0x7fffffff) + 1;
}

function getPrimaryChannelIndex(channels = []) {
  const primary = channels.find((channel) => channel.role === 'PRIMARY') || channels[0];
  return primary?.index != null ? integerValue(primary.index, 0) : 0;
}

function getGatewayHex(profile) {
  return toHexNodeIdSafe(profile.hex_id || profile.node_id || profile.id);
}

function getRootTopic(profile) {
  return normalizeTopicPath(profile.mqtt_root_topic || `msh/${profile.mqtt_region_code || 'US'}/2`);
}

function getChannelTopic(profile) {
  return sanitizeTopicSegment(profile.mqtt_channel_name || 'LongFast');
}

function resolveChannelContext(profile, overrideChannel = null) {
  const channels = Array.isArray(profile?.channels) ? profile.channels : [];
  const defaultIndex = getPrimaryChannelIndex(channels);
  const defaultChannel = channels.find((channel) => integerValue(channel?.index, -1) === defaultIndex)
    || channels.find((channel) => channel?.role === 'PRIMARY')
    || channels[0]
    || null;

  if (overrideChannel == null || String(overrideChannel).trim() === '') {
    return {
      channelIndex: defaultIndex,
      channelTopic: sanitizeTopicSegment(defaultChannel?.name) || getChannelTopic(profile),
    };
  }

  const requestedIndex = integerValue(overrideChannel, defaultIndex);
  const requestedChannel = channels.find((channel) => integerValue(channel?.index, -1) === requestedIndex) || null;

  return {
    channelIndex: requestedIndex,
    channelTopic: sanitizeTopicSegment(requestedChannel?.name) || sanitizeTopicSegment(defaultChannel?.name) || getChannelTopic(profile),
  };
}

function getCommonContext(profile, { channel = null } = {}) {
  const fromNode = toNodeNumber(profile.node_id);
  const gatewayId = getGatewayHex(profile);
  if (!fromNode || !gatewayId) {
    throw new Error('Virtual node requires a valid node ID');
  }

  const channelContext = resolveChannelContext(profile, channel);

  return {
    channelIndex: channelContext.channelIndex,
    channelTopic: channelContext.channelTopic,
    fromNode,
    gatewayId,
    rootTopic: getRootTopic(profile),
  };
}

function createClient({ reconnect = true, clientIdSuffix = '' } = {}) {
  return mqtt.connect(MQTT_BROKER, {
    username: MQTT_USERNAME,
    password: MQTT_PASSWORD,
    clientId: `mesh-radar-sim-${clientIdSuffix || Math.random().toString(16).slice(2, 10)}`,
    reconnectPeriod: reconnect ? 5000 : 0,
    connectTimeout: 15000,
  });
}

function createManagedClient(profile) {
  const gatewayId = getGatewayHex(profile) || Math.random().toString(16).slice(2, 10);
  return mqtt.connect(MQTT_BROKER, {
    username: MQTT_USERNAME,
    password: MQTT_PASSWORD,
    clientId: `mesh-radar-sim-${gatewayId.slice(1)}`,
    reconnectPeriod: 5000,
    connectTimeout: 15000,
    will: {
      topic: `stat/${gatewayId}`,
      payload: 'offline',
      qos: 0,
      retain: false,
    },
  });
}

function publish(client, topic, payload, options = {}) {
  return new Promise((resolve, reject) => {
    client.publish(topic, payload, { qos: 0, retain: false, ...options }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function waitForConnect(client) {
  return new Promise((resolve, reject) => {
    if (client.connected) {
      resolve();
      return;
    }

    const onConnect = () => {
      cleanup();
      resolve();
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };

    function cleanup() {
      client.off('connect', onConnect);
      client.off('error', onError);
    }

    client.once('connect', onConnect);
    client.once('error', onError);
  });
}

async function withClient(profile, fn) {
  const existing = sessions.get(String(profile.node_id));
  if (existing?.connected) {
    return fn(existing.client);
  }

  const client = createClient({ reconnect: false });
  await waitForConnect(client);

  try {
    return await fn(client);
  } finally {
    client.end(true);
  }
}

function buildEnvelopeBuffer({ fromNode, toNode, channelIndex, packetId, timestamp, portnum, payloadBytes, priority, wantAck = false, wantResponse = false, channelTopic, gatewayId }) {
  const envelope = ServiceEnvelope.create({
    packet: {
      from: fromNode >>> 0,
      to: toNode >>> 0,
      channel: channelIndex >>> 0,
      decoded: {
        portnum,
        payload: payloadBytes,
        wantResponse,
        dest: toNode >>> 0,
        source: fromNode >>> 0,
      },
      id: packetId >>> 0,
      rxTime: timestamp >>> 0,
      hopLimit: toNode === MQTT_BROADCAST_NODE ? 3 : 1,
      wantAck,
      priority,
      viaMqtt: true,
      hopStart: toNode === MQTT_BROADCAST_NODE ? 3 : 1,
    },
    channelId: channelTopic,
    gatewayId,
  });

  return ServiceEnvelope.encode(envelope).finish();
}

async function publishPacketPair(client, {
  rootTopic,
  channelTopic,
  gatewayId,
  binaryPayload,
  jsonPayload,
}) {
  const clearTopic = `${rootTopic}/c/${channelTopic}/${gatewayId}`;
  const jsonTopic = `${rootTopic}/json/${channelTopic}/${gatewayId}`;

  await Promise.all([
    publish(client, clearTopic, binaryPayload),
    publish(client, jsonTopic, JSON.stringify(jsonPayload)),
  ]);

  return {
    clear_topic: clearTopic,
    json_topic: jsonTopic,
  };
}

function buildNodeInfoPayload(profile, enumNumbers) {
  const gatewayId = getGatewayHex(profile);
  return User.encode(User.create({
    id: gatewayId,
    longName: String(profile.long_name || `Virtual ${profile.node_id}`),
    shortName: String(profile.short_name || '').trim() || String(profile.node_id).slice(-4),
    hwModel: enumNumbers.hardware_model,
    role: enumNumbers.device_role,
  })).finish();
}

function buildPositionPayload(profile) {
  const latitudeI = fixedPosition(profile.lat);
  const longitudeI = fixedPosition(profile.lon);
  if (latitudeI == null || longitudeI == null) {
    return null;
  }

  const now = currentTimestamp();
  return Position.encode(Position.create({
    latitudeI,
    longitudeI,
    altitude: integerValue(profile.altitude, 0),
    time: now,
    locationSource: 1,
    altitudeSource: 1,
    timestamp: now,
    precisionBits: integerValue(profile.mqtt_position_precision, 16),
  })).finish();
}

function buildMapReportPayload(profile, enumNumbers) {
  const latitudeI = fixedPosition(profile.lat);
  const longitudeI = fixedPosition(profile.lon);
  if (latitudeI == null || longitudeI == null) {
    return null;
  }

  return MapReport.encode(MapReport.create({
    longName: String(profile.long_name || `Virtual ${profile.node_id}`),
    shortName: String(profile.short_name || '').trim() || String(profile.node_id).slice(-4),
    role: enumNumbers.device_role,
    hwModel: enumNumbers.hardware_model,
    firmwareVersion: String(profile.mqtt_firmware_version || 'Mesh Radar Virtual'),
    region: enumNumbers.region_code,
    modemPreset: enumNumbers.modem_preset,
    hasDefaultChannel: Boolean(profile.mqtt_has_default_channel),
    latitudeI,
    longitudeI,
    altitude: integerValue(profile.altitude, 0),
    positionPrecision: integerValue(profile.mqtt_position_precision, 16),
    numOnlineLocalNodes: integerValue(profile.mqtt_online_local_nodes, profile.observed_nodes?.length || 0),
    hasOptedReportLocation: Boolean(profile.mqtt_report_location),
  })).finish();
}

function buildBaseJson(profile, { type, packetId, timestamp, toNode, channel = null }) {
  const fromNode = toNodeNumber(profile.node_id);
  const gatewayId = getGatewayHex(profile);
  const channelContext = resolveChannelContext(profile, channel);
  return {
    channel: channelContext.channelIndex,
    from: fromNode,
    id: packetId,
    sender: gatewayId,
    timestamp,
    to: toNode === MQTT_BROADCAST_NODE ? -1 : toNode,
    type,
  };
}

async function resolveEnumNumbers(profile) {
  const enums = await getMeshtasticEnums();
  return {
    hardware_model: enumNumber(enums.hardware_models, profile.hardware_model, 0),
    device_role: enumNumber(enums.device_roles, profile.device_role, 0),
    region_code: enumNumber(enums.region_codes, profile.mqtt_region_code, 0),
    modem_preset: enumNumber(enums.modem_presets, profile.mqtt_modem_preset, 0),
  };
}

async function publishNodeInfo(client, profile) {
  const enumNumbers = await resolveEnumNumbers(profile);
  const context = getCommonContext(profile);
  const packetId = nextPacketId();
  const timestamp = currentTimestamp();
  const binaryPayload = buildEnvelopeBuffer({
    ...context,
    toNode: MQTT_BROADCAST_NODE,
    packetId,
    timestamp,
    portnum: PORTNUM.NODEINFO_APP,
    payloadBytes: buildNodeInfoPayload(profile, enumNumbers),
    priority: PRIORITY.BACKGROUND,
    wantResponse: true,
  });

  const jsonPayload = {
    ...buildBaseJson(profile, { type: 'nodeinfo', packetId, timestamp, toNode: MQTT_BROADCAST_NODE }),
    payload: {
      hardware: enumNumbers.hardware_model,
      id: context.gatewayId,
      longname: String(profile.long_name || `Virtual ${profile.node_id}`),
      shortname: String(profile.short_name || '').trim() || String(profile.node_id).slice(-4),
      role: enumNumbers.device_role,
    },
  };

  return publishPacketPair(client, {
    ...context,
    binaryPayload,
    jsonPayload,
  });
}

async function publishPosition(client, profile) {
  const positionPayload = buildPositionPayload(profile);
  if (!positionPayload || profile.mqtt_report_location === false) {
    return null;
  }

  const context = getCommonContext(profile);
  const packetId = nextPacketId();
  const timestamp = currentTimestamp();
  const latitudeI = fixedPosition(profile.lat);
  const longitudeI = fixedPosition(profile.lon);
  const binaryPayload = buildEnvelopeBuffer({
    ...context,
    toNode: MQTT_BROADCAST_NODE,
    packetId,
    timestamp,
    portnum: PORTNUM.POSITION_APP,
    payloadBytes: positionPayload,
    priority: PRIORITY.BACKGROUND,
    wantResponse: true,
  });

  const jsonPayload = {
    ...buildBaseJson(profile, { type: 'position', packetId, timestamp, toNode: MQTT_BROADCAST_NODE }),
    payload: {
      latitude_i: latitudeI,
      longitude_i: longitudeI,
      altitude: integerValue(profile.altitude, 0),
      time: timestamp,
      timestamp,
      precision_bits: integerValue(profile.mqtt_position_precision, 16),
    },
  };

  return publishPacketPair(client, {
    ...context,
    binaryPayload,
    jsonPayload,
  });
}

async function publishMapReport(client, profile) {
  const enumNumbers = await resolveEnumNumbers(profile);
  const mapReportPayload = buildMapReportPayload(profile, enumNumbers);
  if (!mapReportPayload) {
    return null;
  }

  const context = getCommonContext(profile);
  const packetId = nextPacketId();
  const timestamp = currentTimestamp();
  const latitudeI = fixedPosition(profile.lat);
  const longitudeI = fixedPosition(profile.lon);
  const binaryPayload = buildEnvelopeBuffer({
    ...context,
    toNode: MQTT_BROADCAST_NODE,
    packetId,
    timestamp,
    portnum: PORTNUM.MAP_REPORT_APP,
    payloadBytes: mapReportPayload,
    priority: PRIORITY.BACKGROUND,
    wantResponse: false,
  });

  const jsonPayload = {
    ...buildBaseJson(profile, { type: 'mapreport', packetId, timestamp, toNode: MQTT_BROADCAST_NODE }),
    payload: {
      long_name: String(profile.long_name || `Virtual ${profile.node_id}`),
      short_name: String(profile.short_name || '').trim() || String(profile.node_id).slice(-4),
      role: enumNumbers.device_role,
      hw_model: enumNumbers.hardware_model,
      firmware_version: String(profile.mqtt_firmware_version || 'Mesh Radar Virtual'),
      region: enumNumbers.region_code,
      modem_preset: enumNumbers.modem_preset,
      has_default_channel: Boolean(profile.mqtt_has_default_channel),
      latitude_i: latitudeI,
      longitude_i: longitudeI,
      altitude: integerValue(profile.altitude, 0),
      position_precision: integerValue(profile.mqtt_position_precision, 16),
      num_online_local_nodes: integerValue(profile.mqtt_online_local_nodes, profile.observed_nodes?.length || 0),
      has_opted_report_location: Boolean(profile.mqtt_report_location),
    },
  };

  return publishPacketPair(client, {
    ...context,
    binaryPayload,
    jsonPayload,
  });
}

async function publishStatus(client, profile, state) {
  const gatewayId = getGatewayHex(profile);
  if (!gatewayId) return null;

  const topic = `stat/${gatewayId}`;
  await publish(client, topic, state);
  return { status_topic: topic, state };
}

function normalizeAnnounceTypes(types) {
  const values = Array.isArray(types)
    ? types
    : String(types || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);

  if (!values.length) return DEFAULT_ANNOUNCE_TYPES;
  return [...new Set(values.filter((value) => DEFAULT_ANNOUNCE_TYPES.includes(value)))];
}

async function announceVirtualNode(profile, { client = null, types = DEFAULT_ANNOUNCE_TYPES } = {}) {
  const normalizedTypes = normalizeAnnounceTypes(types);
  const execute = async (activeClient) => {
    const published = [];
    await publishStatus(activeClient, profile, 'online');

    for (const type of normalizedTypes) {
      let result = null;
      if (type === 'nodeinfo') result = await publishNodeInfo(activeClient, profile);
      if (type === 'position') result = await publishPosition(activeClient, profile);
      if (type === 'mapreport') result = await publishMapReport(activeClient, profile);
      if (result) published.push({ type, ...result });
    }

    return {
      published,
      count: published.length,
    };
  };

  if (client) {
    return execute(client);
  }

  return withClient(profile, execute);
}

async function sendVirtualTextMessage(profile, { text, toNodeId = null, channel = null } = {}) {
  const content = String(text || '');
  const textBytes = Buffer.from(content, 'utf8');

  if (!textBytes.length) {
    throw new Error('Text is required');
  }

  if (textBytes.length > MAX_TEXT_BYTES) {
    throw new Error(`Text is too long (${textBytes.length} bytes, max ${MAX_TEXT_BYTES})`);
  }

  const toNode = toNodeNumber(toNodeId) || MQTT_BROADCAST_NODE;
  return withClient(profile, async (client) => {
    const context = getCommonContext(profile, { channel });
    const packetId = nextPacketId();
    const timestamp = currentTimestamp();
    const binaryPayload = buildEnvelopeBuffer({
      ...context,
      toNode,
      packetId,
      timestamp,
      portnum: PORTNUM.TEXT_MESSAGE_APP,
      payloadBytes: textBytes,
      priority: PRIORITY.DEFAULT,
      wantAck: toNode !== MQTT_BROADCAST_NODE,
      wantResponse: false,
    });

    const jsonPayload = {
      ...buildBaseJson(profile, { type: 'text', packetId, timestamp, toNode, channel }),
      payload: {
        text: content,
      },
    };

    const topics = await publishPacketPair(client, {
      ...context,
      binaryPayload,
      jsonPayload,
    });

    await publishStatus(client, profile, 'online');

    return {
      ...topics,
      message: content,
      to_node_id: toNode === MQTT_BROADCAST_NODE ? null : String(toNode),
    };
  });
}

function buildSessionKey(profile) {
  return JSON.stringify({
    mqtt_enabled: Boolean(profile.mqtt_enabled),
    mqtt_root_topic: getRootTopic(profile),
    mqtt_channel_name: getChannelTopic(profile),
    mqtt_region_code: profile.mqtt_region_code,
    mqtt_modem_preset: profile.mqtt_modem_preset,
    mqtt_firmware_version: profile.mqtt_firmware_version,
    mqtt_has_default_channel: Boolean(profile.mqtt_has_default_channel),
    mqtt_report_location: Boolean(profile.mqtt_report_location),
    mqtt_position_precision: profile.mqtt_position_precision,
    mqtt_online_local_nodes: profile.mqtt_online_local_nodes,
    mqtt_broadcast_interval_seconds: profile.mqtt_broadcast_interval_seconds,
    lat: profile.lat,
    lon: profile.lon,
    altitude: profile.altitude,
    hardware_model: profile.hardware_model,
    device_role: profile.device_role,
    channels: profile.channels,
    long_name: profile.long_name,
    short_name: profile.short_name,
  });
}

function clearSessionTimer(session) {
  if (session.timer) {
    clearInterval(session.timer);
    session.timer = null;
  }
}

function stopManagedSession(nodeId) {
  const key = String(nodeId);
  const session = sessions.get(key);
  if (!session) return;

  clearSessionTimer(session);
  session.client.end(true);
  sessions.delete(key);
}

function startManagedSession(profile) {
  const nodeId = String(profile.node_id);
  const session = {
    client: createManagedClient(profile),
    connected: false,
    key: buildSessionKey(profile),
    timer: null,
  };

  session.client.on('connect', async () => {
    session.connected = true;
    try {
      await announceVirtualNode(profile, { client: session.client });
    } catch (err) {
      console.error(`[MQTT simulator] Initial announce failed for ${nodeId}: ${err.message}`);
    }

    clearSessionTimer(session);
    const intervalMs = Math.max(30, integerValue(profile.mqtt_broadcast_interval_seconds, 900)) * 1000;
    session.timer = setInterval(async () => {
      try {
        await announceVirtualNode(profile, { client: session.client });
      } catch (err) {
        console.error(`[MQTT simulator] Periodic announce failed for ${nodeId}: ${err.message}`);
      }
    }, intervalMs);
  });

  session.client.on('close', () => {
    session.connected = false;
    clearSessionTimer(session);
  });

  session.client.on('error', (err) => {
    console.error(`[MQTT simulator] ${nodeId}: ${err.message}`);
  });

  sessions.set(nodeId, session);
}

function syncVirtualMqttSimulation(nodes = []) {
  const desired = new Map(
    (Array.isArray(nodes) ? nodes : [])
      .filter((node) => Boolean(node?.mqtt_enabled))
      .map((node) => [String(node.node_id), { node, key: buildSessionKey(node) }]),
  );

  for (const [nodeId, session] of sessions.entries()) {
    const target = desired.get(nodeId);
    if (!target || target.key !== session.key) {
      stopManagedSession(nodeId);
    }
  }

  for (const [nodeId, target] of desired.entries()) {
    if (!sessions.has(nodeId)) {
      startManagedSession(target.node);
    }
  }
}

function stopAllVirtualMqttSimulation() {
  for (const nodeId of [...sessions.keys()]) {
    stopManagedSession(nodeId);
  }
}

module.exports = {
  announceVirtualNode,
  sendVirtualTextMessage,
  stopAllVirtualMqttSimulation,
  syncVirtualMqttSimulation,
};
