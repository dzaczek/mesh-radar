require('dotenv').config();
const { fetchNode } = require('./api');
const { getNode, upsertNode, searchKnownNodes, getKnownNodes } = require('./store');
const { normalizeCoordinate, normalizeNodeId, toHexNodeId } = require('./node-utils');

const NODE_CACHE_TTL = parseInt(process.env.NODE_CACHE_TTL_SECONDS || '3600', 10);

function hydrateNodeRecord(record = {}) {
  if (!record?.node_id) return null;

  return {
    node_id: String(record.node_id),
    long_name: record.long_name || record.longName || null,
    short_name: record.short_name || record.shortName || null,
    lat: normalizeCoordinate(record.latitude ?? record.lat),
    lon: normalizeCoordinate(record.longitude ?? record.lon),
    altitude: record.altitude ?? null,
    last_heard: record.last_heard || record.lastHeard || null,
    cached_at: record.cached_at || Math.floor(Date.now() / 1000),
    hex_id: toHexNodeId(record.node_id),
    label: record.label || null,
    is_tracked: Boolean(record.is_tracked),
    is_virtual: Boolean(record.is_virtual),
    added_at: record.added_at || null,
  };
}

async function getNodeWithCache(nodeId, { forceRefresh = false } = {}) {
  const normalizedId = normalizeNodeId(nodeId);
  if (!normalizedId) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  const cached = getNode(normalizedId);

  if (!forceRefresh && cached && nowSec - cached.cached_at < NODE_CACHE_TTL) {
    return hydrateNodeRecord(cached);
  }

  try {
    const data = await fetchNode(normalizedId);
    const record = hydrateNodeRecord(data.node || data || { node_id: normalizedId });
    upsertNode(record);
    return record;
  } catch (err) {
    return cached ? hydrateNodeRecord(cached) : null;
  }
}

async function searchNodes(query, { limit = 25 } = {}) {
  const trimmed = String(query || '').trim();
  let results = searchKnownNodes(trimmed, limit).map(hydrateNodeRecord).filter(Boolean);

  const normalizedId = normalizeNodeId(trimmed);
  const hasExactId = normalizedId && results.some((node) => node.node_id === normalizedId);

  if (normalizedId && !hasExactId) {
    const fetched = await getNodeWithCache(normalizedId, { forceRefresh: true });
    if (fetched) {
      results.unshift(fetched);
    }
  }

  const seen = new Set();
  return results.filter((node) => {
    if (seen.has(node.node_id)) return false;
    seen.add(node.node_id);
    return true;
  }).slice(0, limit);
}

function listKnownNodes({ withLocationOnly = false, limit = 500 } = {}) {
  return getKnownNodes({ withLocationOnly, limit }).map(hydrateNodeRecord).filter(Boolean);
}

async function getNodeDetails(nodeId, { forceRefresh = false } = {}) {
  const normalizedId = normalizeNodeId(nodeId);
  if (!normalizedId) return null;

  const cached = getNodeWithCache(normalizedId, { forceRefresh });
  let apiNode = null;

  try {
    const data = await fetchNode(normalizedId);
    apiNode = data?.node || data || null;
  } catch (err) {
    apiNode = null;
  }

  const cachedNode = await cached;

  return {
    node_id: normalizedId,
    hex_id: toHexNodeId(normalizedId),
    long_name: apiNode?.long_name || cachedNode?.long_name || null,
    short_name: apiNode?.short_name || cachedNode?.short_name || null,
    lat: normalizeCoordinate(apiNode?.latitude ?? cachedNode?.lat),
    lon: normalizeCoordinate(apiNode?.longitude ?? cachedNode?.lon),
    altitude: apiNode?.altitude ?? cachedNode?.altitude ?? null,
    last_heard: cachedNode?.last_heard ?? null,
    api_node: apiNode,
  };
}

module.exports = {
  getNodeDetails,
  getNodeWithCache,
  hydrateNodeRecord,
  listKnownNodes,
  searchNodes,
};
