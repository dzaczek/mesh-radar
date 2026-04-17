require('dotenv').config();
const { fetchAllMessages, fetchNeighbours } = require('./api');
const { hasVirtualNode, upsertHearing, upsertTextMessage, getTrackedNodes } = require('./store');
const { getNodeWithCache } = require('./nodes');
const TRIANGULATION_SOURCE  = process.env.TRIANGULATION_SOURCE || 'both';

async function collectMessagesForNode(trackedNodeId) {
  console.log(`[collector] Fetching messages for node ${trackedNodeId}...`);
  const messages = await fetchAllMessages(trackedNodeId);
  console.log(`[collector] Got ${messages.length} messages for ${trackedNodeId}`);

  let inserted = 0;
  for (const msg of messages) {
    const gatewayId = String(msg.gateway_id || msg.gatewayId || '');
    const createdAt = msg.created_at
      ? Math.floor(new Date(msg.created_at).getTime() / 1000)
      : Math.floor(Date.now() / 1000);
    const updatedAt = msg.updated_at
      ? Math.floor(new Date(msg.updated_at).getTime() / 1000)
      : createdAt;
    const timestamp = msg.rx_time != null
      ? parseInt(String(msg.rx_time), 10)
      : createdAt;

    const nodeInfo = gatewayId ? await getNodeWithCache(gatewayId) : null;
    upsertTextMessage({
      tracked_node_id: trackedNodeId,
      source_message_id: String(msg.id),
      packet_id: msg.packet_id != null ? String(msg.packet_id) : null,
      from_node_id: String(msg.from || trackedNodeId),
      to_node_id: msg.to != null ? String(msg.to) : null,
      gateway_id: gatewayId || null,
      gateway_name: nodeInfo ? (nodeInfo.long_name || nodeInfo.short_name || gatewayId) : (gatewayId || null),
      gateway_lat: nodeInfo ? nodeInfo.lat : null,
      gateway_lon: nodeInfo ? nodeInfo.lon : null,
      channel: msg.channel ?? null,
      channel_id: msg.channel_id || null,
      text: String(msg.text || ''),
      rx_time: Number.isFinite(timestamp) ? timestamp : createdAt,
      created_at: createdAt,
      updated_at: updatedAt,
      rx_snr: msg.rx_snr != null ? parseFloat(msg.rx_snr) : (msg.snr ?? null),
      rx_rssi: msg.rx_rssi ?? msg.rssi ?? null,
      hop_limit: msg.hop_limit ?? null,
      source: 'api',
    });

    if (!gatewayId) continue;
    if (nodeInfo && (nodeInfo.lat == null || nodeInfo.lon == null)) {
      continue; // keep text message, skip hearing without map point
    }

    const result = upsertHearing({
      tracked_node_id: trackedNodeId,
      message_id:      String(msg.id),
      gateway_id:      gatewayId,
      timestamp,
      gateway_lat:  nodeInfo ? nodeInfo.lat  : null,
      gateway_lon:  nodeInfo ? nodeInfo.lon  : null,
      gateway_name: nodeInfo ? (nodeInfo.long_name || nodeInfo.short_name || gatewayId) : gatewayId,
      snr:  msg.rx_snr != null ? parseFloat(msg.rx_snr) : (msg.snr ?? null),
      rssi: msg.rx_rssi ?? msg.rssi ?? null,
      source: 'api',
    });
    if (result.changes > 0) inserted++;
  }
  return inserted;
}

async function collectNeighboursForNode(trackedNodeId) {
  let neighbours;
  try {
    neighbours = await fetchNeighbours(trackedNodeId);
  } catch (err) {
    console.warn(`[collector] Neighbours unavailable for ${trackedNodeId}: ${err.message}`);
    return 0;
  }

  let inserted = 0;
  const nowSec = Math.floor(Date.now() / 1000);

  for (const neighbour of neighbours) {
    const nodeId = String(neighbour.node_id || neighbour.nodeId || neighbour.id || '');
    if (!nodeId) continue;

    const nodeInfo = await getNodeWithCache(nodeId);
    if (!nodeInfo || nodeInfo.lat == null || nodeInfo.lon == null) continue;

    const hourBucket = Math.floor(nowSec / 3600);
    const result = upsertHearing({
      tracked_node_id: trackedNodeId,
      message_id:      `neighbour:${nodeId}:${hourBucket}`,
      gateway_id:      nodeId,
      timestamp:       nowSec,
      gateway_lat:     nodeInfo.lat,
      gateway_lon:     nodeInfo.lon,
      gateway_name:    nodeInfo.long_name || nodeInfo.short_name || nodeId,
      snr:  neighbour.snr  ?? null,
      rssi: neighbour.rssi ?? null,
      source: 'api',
    });
    if (result.changes > 0) inserted++;
  }
  return inserted;
}

// Zbierz dane dla wszystkich tracked nodes z bazy
async function collect() {
  const nodes = getTrackedNodes();

  if (nodes.length === 0) {
    console.warn('[collector] No tracked nodes in database. Add a node via the web UI.');
    return 0;
  }

  let total = 0;
  for (const node of nodes) {
    const id = node.node_id;
    if (hasVirtualNode(id)) {
      console.log(`[collector] Skipping virtual node ${id}`);
      continue;
    }

    try {
      if (TRIANGULATION_SOURCE === 'messages' || TRIANGULATION_SOURCE === 'both') {
        total += await collectMessagesForNode(id);
      }
      if (TRIANGULATION_SOURCE === 'neighbours' || TRIANGULATION_SOURCE === 'both') {
        total += await collectNeighboursForNode(id);
      }
    } catch (err) {
      console.error(`[collector] Error collecting for ${id}: ${err.message}`);
    }
  }

  console.log(`[collector] Total new records: ${total}`);
  return total;
}

module.exports = { collect, collectMessagesForNode, getNodeWithCache };
