require('dotenv').config();
const { fetchAllMessages, fetchNeighbours } = require('./api');
const { hasVirtualNode, upsertHearing, getTrackedNodes } = require('./store');
const { getNodeWithCache } = require('./nodes');
const TRIANGULATION_SOURCE  = process.env.TRIANGULATION_SOURCE || 'both';

async function collectMessagesForNode(trackedNodeId) {
  console.log(`[collector] Fetching messages for node ${trackedNodeId}...`);
  const messages = await fetchAllMessages(trackedNodeId);
  console.log(`[collector] Got ${messages.length} messages for ${trackedNodeId}`);

  let inserted = 0;
  for (const msg of messages) {
    const gatewayId = String(msg.gateway_id || msg.gatewayId || '');
    if (!gatewayId) continue;

    const timestamp = msg.created_at
      ? Math.floor(new Date(msg.created_at).getTime() / 1000)
      : Math.floor(Date.now() / 1000);

    const nodeInfo = await getNodeWithCache(gatewayId);
    if (nodeInfo && (nodeInfo.lat == null || nodeInfo.lon == null)) {
      continue; // no position — skip silently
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

module.exports = { collect, getNodeWithCache };
