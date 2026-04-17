require('dotenv').config();
const mqtt = require('mqtt');
const protobuf = require('protobufjs');
const { upsertHearing, upsertTextMessage, getTrackedNodes } = require('./store');
const { getNodeWithCache } = require('./nodes');
const { normalizeNodeId } = require('./node-utils');
const MQTT_BROKER = process.env.MQTT_BROKER || 'mqtt://mqtt.meshtastic.org';
const MQTT_USERNAME = process.env.MQTT_USERNAME || '';
const MQTT_PASSWORD = process.env.MQTT_PASSWORD || '';

// Minimalne definicje protobuf — tylko pola których potrzebujemy
const PROTO_DEF = `
syntax = "proto3";
message MeshPacket {
  uint32 from    = 1;
  uint32 to      = 2;
  uint32 channel = 3;
  bytes  encrypted = 5;
  uint32 id      = 6;
  fixed32 rx_time = 7;
  float  rx_snr  = 9;
  int32  rx_rssi = 13;
  uint32 hop_start = 16;
}
message ServiceEnvelope {
  MeshPacket packet     = 1;
  string     channel_id = 2;
  string     gateway_id = 3;
}
`;

// Konwertuj !hexid → decimal string
function gatewayHexToDecStr(gwId) {
  if (!gwId) return null;
  const hex = gwId.startsWith('!') ? gwId.slice(1) : gwId;
  const num = parseInt(hex, 16);
  return isNaN(num) ? gwId : String(num);
}

function getTrackedNodeIds() {
  return new Set(getTrackedNodes().map((node) => String(node.node_id)));
}

async function handleTextMessage({ from, to, id, timestamp, rx_snr, rx_rssi, gatewayId, channel, channelId, text, hopLimit }) {
  const trackedNodeId = normalizeNodeId(from);
  if (!trackedNodeId) return;

  const trackedNodeIds = getTrackedNodeIds();
  if (!trackedNodeIds.has(trackedNodeId)) return;

  const gatewayDecStr = gatewayHexToDecStr(gatewayId);
  const nodeInfo = gatewayDecStr ? await getNodeWithCache(gatewayDecStr) : null;
  const createdAt = timestamp || Math.floor(Date.now() / 1000);

  upsertTextMessage({
    tracked_node_id: trackedNodeId,
    source_message_id: `mqtt:${trackedNodeId}:${String(id || createdAt)}:${gatewayDecStr || gatewayId || 'unknown'}`,
    packet_id: id != null ? String(id) : null,
    from_node_id: trackedNodeId,
    to_node_id: to != null ? String(to) : null,
    gateway_id: gatewayDecStr || null,
    gateway_name: nodeInfo ? (nodeInfo.long_name || nodeInfo.short_name || gatewayId) : (gatewayDecStr || gatewayId || null),
    gateway_lat: nodeInfo ? nodeInfo.lat : null,
    gateway_lon: nodeInfo ? nodeInfo.lon : null,
    channel: channel ?? null,
    channel_id: channelId || null,
    text: String(text || ''),
    rx_time: createdAt,
    created_at: createdAt,
    updated_at: createdAt,
    rx_snr: rx_snr ?? null,
    rx_rssi: rx_rssi ?? null,
    hop_limit: hopLimit ?? null,
    source: 'mqtt',
  });
}

async function handlePacket({ from, to, id, rx_time, rx_snr, rx_rssi, gatewayId, channelId }) {
  const trackedNodeId = normalizeNodeId(from);
  if (!trackedNodeId) return;

  const trackedNodeIds = getTrackedNodeIds();
  if (!trackedNodeIds.has(trackedNodeId)) return;

  const gatewayDecStr = gatewayHexToDecStr(gatewayId);
  if (!gatewayDecStr) return;
  if (gatewayDecStr === trackedNodeId) return;

  const timestamp = rx_time || Math.floor(Date.now() / 1000);
  const nodeInfo = await getNodeWithCache(gatewayDecStr);

  if (!nodeInfo || nodeInfo.lat == null || nodeInfo.lon == null) {
    console.log(`[MQTT] gateway ${gatewayId} (${gatewayDecStr}) brak pozycji, pomijam`);
    return;
  }

  const messageId = `mqtt:${id || Date.now()}`;
  const result = upsertHearing({
    tracked_node_id: trackedNodeId,
    message_id: messageId,
    gateway_id: gatewayDecStr,
    timestamp,
    gateway_lat: nodeInfo.lat,
    gateway_lon: nodeInfo.lon,
    gateway_name: nodeInfo.long_name || nodeInfo.short_name || gatewayId,
    snr: rx_snr ?? null,
    rssi: rx_rssi ?? null,
    source: 'mqtt',
  });

  if (result.changes > 0) {
    console.log(`[MQTT] ${trackedNodeId} heard by ${nodeInfo.long_name || gatewayId} | SNR: ${rx_snr} | RSSI: ${rx_rssi}`);
  }
}

async function startMqttListener({ onStats } = {}) {
  // Załaduj proto
  const root = protobuf.parse(PROTO_DEF).root;
  const ServiceEnvelope = root.lookupType('ServiceEnvelope');

  const client = mqtt.connect(MQTT_BROKER, {
    username: MQTT_USERNAME,
    password: MQTT_PASSWORD,
    clientId: `meshtastic-tracker-${Math.random().toString(16).slice(2, 8)}`,
    reconnectPeriod: 5000,
    connectTimeout: 15000,
  });

  const stats = { received: 0, ours: 0, errors: 0 };

  const TOPICS = (process.env.MQTT_TOPICS || 'msh/+/2/e/#,msh/+/2/json/#')
    .split(',')
    .map((topic) => topic.trim())
    .filter(Boolean);

  client.on('connect', () => {
    console.log(`[MQTT] Połączono z ${MQTT_BROKER}`);
    client.subscribe(TOPICS, { qos: 0 }, (err) => {
      if (err) console.error('[MQTT] Błąd subskrypcji:', err.message);
      else console.log('[MQTT] Subskrybowano:', TOPICS.join(', '));
    });
  });

  client.on('reconnect', () => console.log('[MQTT] Ponowne połączenie...'));
  client.on('error', (err) => console.error('[MQTT] Błąd:', err.message));
  client.on('offline', () => console.warn('[MQTT] Offline'));

  client.on('message', async (topic, payload) => {
    stats.received++;
    if (onStats) onStats(stats);

    try {
      // JSON format: msh/+/2/json/+/+
      if (topic.includes('/json/')) {
        const msg = JSON.parse(payload.toString());
        const from = msg.from ?? msg.sender_id;
        if (!from) return;
        const fromId = normalizeNodeId(from);
        if (!fromId) return;

        // Wyciągnij gateway z tematu: msh/region/2/json/channel/!gateway
        const parts = topic.split('/');
        const gwHex = parts[parts.length - 1];
        const channelId = msg.channel_id || parts[parts.length - 2];

        if (msg.type === 'text') {
          await handleTextMessage({
            from: fromId,
            to: msg.to,
            id: msg.id,
            timestamp: msg.timestamp,
            rx_snr: msg.snr,
            rx_rssi: msg.rssi,
            gatewayId: gwHex,
            channel: msg.channel,
            channelId,
            text: msg.payload?.text ?? msg.text ?? '',
            hopLimit: msg.hop_limit ?? msg.hopLimit ?? null,
          });
        }

        await handlePacket({
          from: fromId,
          to: msg.to,
          id: msg.id,
          rx_time: msg.timestamp,
          rx_snr: msg.snr,
          rx_rssi: msg.rssi,
          gatewayId: gwHex,
          channelId,
        });
        if (getTrackedNodeIds().has(fromId)) stats.ours++;
        return;
      }

      // Binary protobuf format: msh/+/2/e/+/+
      const envelope = ServiceEnvelope.decode(payload);
      const pkt = envelope.packet;
      if (!pkt) return;

      const fromNum = pkt.from >>> 0; // traktuj jako uint32
      const fromId = String(fromNum);

      if (getTrackedNodeIds().has(fromId)) stats.ours++;

      await handlePacket({
        from: fromId,
        to: pkt.to >>> 0,
        id: pkt.id >>> 0,
        rx_time: pkt.rxTime || pkt.rx_time,
        rx_snr: pkt.rxSnr ?? pkt.rx_snr,
        rx_rssi: pkt.rxRssi ?? pkt.rx_rssi,
        gatewayId: envelope.gatewayId || envelope.gateway_id,
        channelId: envelope.channelId || envelope.channel_id,
      });

    } catch (err) {
      stats.errors++;
      // Ignoruj błędy dekodowania (niepowiązane pakiety)
    }
  });

  return client;
}

module.exports = { startMqttListener };
