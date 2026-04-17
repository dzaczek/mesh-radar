require('dotenv').config();
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DB_PATH = process.env.DB_PATH || './data/tracker.db';

// Upewnij się, że katalog istnieje
const dir = path.dirname(DB_PATH);
if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

const db = new Database(DB_PATH);

db.pragma('journal_mode = WAL');

// Migracje
try { db.exec(`ALTER TABLE hearings ADD COLUMN source TEXT NOT NULL DEFAULT 'api'`); } catch(e) {}
try { db.exec(`ALTER TABLE hearings ADD COLUMN tracked_node_id TEXT NOT NULL DEFAULT ''`); } catch(e) {}

db.exec(`
  CREATE TABLE IF NOT EXISTS hearings (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    tracked_node_id  TEXT NOT NULL,
    message_id       TEXT NOT NULL,
    gateway_id       TEXT NOT NULL,
    timestamp        INTEGER NOT NULL,
    gateway_lat      REAL,
    gateway_lon      REAL,
    gateway_name     TEXT,
    snr              REAL,
    rssi             INTEGER,
    source           TEXT NOT NULL DEFAULT 'api',
    UNIQUE(tracked_node_id, message_id, gateway_id)
  );

  CREATE TABLE IF NOT EXISTS node_cache (
    node_id     TEXT PRIMARY KEY,
    long_name   TEXT,
    short_name  TEXT,
    lat         REAL,
    lon         REAL,
    altitude    REAL,
    last_heard  INTEGER,
    cached_at   INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tracked_nodes (
    node_id    TEXT PRIMARY KEY,
    label      TEXT,
    hex_id     TEXT,
    added_at   INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS virtual_nodes (
    node_id              TEXT PRIMARY KEY,
    long_name            TEXT,
    short_name           TEXT,
    hex_id               TEXT,
    hardware_model       TEXT NOT NULL,
    device_role          TEXT NOT NULL,
    lat                  REAL,
    lon                  REAL,
    altitude             REAL,
    channels_json        TEXT NOT NULL DEFAULT '[]',
    observed_nodes_json  TEXT NOT NULL DEFAULT '[]',
    created_at           INTEGER NOT NULL,
    updated_at           INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_hearings_tracked_timestamp
    ON hearings (tracked_node_id, timestamp);

  CREATE INDEX IF NOT EXISTS idx_node_cache_name
    ON node_cache (long_name, short_name, node_id);
`);

const stmtUpsertHearing = db.prepare(`
  INSERT OR IGNORE INTO hearings
    (tracked_node_id, message_id, gateway_id, timestamp, gateway_lat, gateway_lon, gateway_name, snr, rssi, source)
  VALUES
    (@tracked_node_id, @message_id, @gateway_id, @timestamp, @gateway_lat, @gateway_lon, @gateway_name, @snr, @rssi, @source)
`);

const stmtUpsertNode = db.prepare(`
  INSERT OR REPLACE INTO node_cache
    (node_id, long_name, short_name, lat, lon, altitude, last_heard, cached_at)
  VALUES
    (@node_id, @long_name, @short_name, @lat, @lon, @altitude, @last_heard, @cached_at)
`);

const stmtGetNode = db.prepare(`
  SELECT * FROM node_cache WHERE node_id = ?
`);

function upsertHearing(hearing) {
  if (!hearing?.tracked_node_id) {
    throw new Error('tracked_node_id is required');
  }

  return stmtUpsertHearing.run({
    source: 'api',
    ...hearing,
    tracked_node_id: String(hearing.tracked_node_id),
  });
}

function upsertNode(node) {
  return stmtUpsertNode.run(node);
}

function getNode(nodeId) {
  return stmtGetNode.get(String(nodeId));
}

function getHearings(windowHours) {
  let query = `SELECT * FROM hearings`;
  const params = [];

  if (windowHours && windowHours !== 'all') {
    const since = Math.floor(Date.now() / 1000) - windowHours * 3600;
    query += ` WHERE timestamp >= ?`;
    params.push(since);
  }

  query += ` ORDER BY timestamp DESC`;
  return db.prepare(query).all(...params);
}

// Agregacja: ile razy każdy gateway słyszał mnie w oknie czasu
function getGatewayStats(windowHours, nodeId) {
  const conditions = [`h.tracked_node_id = ?`];
  const params = [nodeId];

  if (windowHours && windowHours !== 'all') {
    const since = Math.floor(Date.now() / 1000) - windowHours * 3600;
    conditions.push(`h.timestamp >= ?`);
    params.push(since);
  }

  const query = `
    SELECT h.gateway_id, h.gateway_name, h.gateway_lat, h.gateway_lon,
      COUNT(*) as hearing_count, MAX(h.timestamp) as last_heard,
      AVG(h.snr) as avg_snr, AVG(h.rssi) as avg_rssi
    FROM hearings h
    WHERE ${conditions.join(' AND ')}
    GROUP BY h.gateway_id
    ORDER BY hearing_count DESC
  `;
  return db.prepare(query).all(...params);
}

function getTotalMessages(windowHours, nodeId) {
  const conditions = [`tracked_node_id = ?`];
  const params = [nodeId];

  if (windowHours && windowHours !== 'all') {
    const since = Math.floor(Date.now() / 1000) - windowHours * 3600;
    conditions.push(`timestamp >= ?`);
    params.push(since);
  }

  return db.prepare(`SELECT COUNT(DISTINCT message_id) as total FROM hearings WHERE ${conditions.join(' AND ')}`).get(...params).total;
}

function getHearingsInRange(fromSec, toSec, nodeId) {
  return db.prepare(`
    SELECT gateway_id, gateway_name, gateway_lat, gateway_lon,
           timestamp, snr, rssi, source
    FROM hearings
    WHERE tracked_node_id = ? AND timestamp >= ? AND timestamp <= ?
    ORDER BY timestamp ASC
  `).all(nodeId, fromSec, toSec);
}

function getGatewayStatsInRange(fromSec, toSec, nodeId) {
  return db.prepare(`
    SELECT gateway_id, gateway_name, gateway_lat, gateway_lon,
      COUNT(*) as hearing_count, MAX(timestamp) as last_heard,
      AVG(snr) as avg_snr, AVG(rssi) as avg_rssi
    FROM hearings
    WHERE tracked_node_id = ? AND timestamp >= ? AND timestamp <= ?
    GROUP BY gateway_id
    ORDER BY hearing_count DESC
  `).all(nodeId, fromSec, toSec);
}

function getTotalMessagesInRange(fromSec, toSec, nodeId) {
  return db.prepare(`
    SELECT COUNT(DISTINCT message_id) as total FROM hearings
    WHERE tracked_node_id = ? AND timestamp >= ? AND timestamp <= ?
  `).get(nodeId, fromSec, toSec).total;
}

function getDataTimeRange(nodeId) {
  return db.prepare(`
    SELECT MIN(timestamp) as min_ts, MAX(timestamp) as max_ts FROM hearings
    WHERE tracked_node_id = ?
  `).get(nodeId);
}

// ─── Tracked nodes CRUD ──────────────────────────────────────────────────────
function getTrackedNodes() {
  return db.prepare(`SELECT * FROM tracked_nodes ORDER BY added_at ASC`).all();
}

function addTrackedNode({ node_id, label, hex_id }) {
  const nowSec = Math.floor(Date.now() / 1000);
  db.prepare(`
    INSERT OR REPLACE INTO tracked_nodes (node_id, label, hex_id, added_at)
    VALUES (?, ?, ?, ?)
  `).run(String(node_id), label || null, hex_id || null, nowSec);
}

function removeTrackedNode(nodeId) {
  db.prepare(`DELETE FROM tracked_nodes WHERE node_id = ?`).run(String(nodeId));
}

function hasTrackedNode(nodeId) {
  return !!db.prepare(`SELECT 1 FROM tracked_nodes WHERE node_id = ?`).get(String(nodeId));
}

const stmtUpsertVirtualNode = db.prepare(`
  INSERT OR REPLACE INTO virtual_nodes (
    node_id, long_name, short_name, hex_id,
    hardware_model, device_role, lat, lon, altitude,
    channels_json, observed_nodes_json,
    created_at, updated_at
  ) VALUES (
    @node_id, @long_name, @short_name, @hex_id,
    @hardware_model, @device_role, @lat, @lon, @altitude,
    @channels_json, @observed_nodes_json,
    @created_at, @updated_at
  )
`);

function getVirtualNodes() {
  return db.prepare(`
    SELECT * FROM virtual_nodes
    ORDER BY updated_at DESC, created_at DESC
  `).all();
}

function getVirtualNode(nodeId) {
  return db.prepare(`SELECT * FROM virtual_nodes WHERE node_id = ?`).get(String(nodeId));
}

function hasVirtualNode(nodeId) {
  return !!db.prepare(`SELECT 1 FROM virtual_nodes WHERE node_id = ?`).get(String(nodeId));
}

function upsertVirtualNode(node) {
  return stmtUpsertVirtualNode.run(node);
}

function removeVirtualNode(nodeId) {
  db.prepare(`DELETE FROM virtual_nodes WHERE node_id = ?`).run(String(nodeId));
}

const stmtDeleteVirtualHearings = db.prepare(`
  DELETE FROM hearings
  WHERE tracked_node_id = ? AND source = 'virtual'
`);

const replaceVirtualHearings = db.transaction((trackedNodeId, hearings = []) => {
  stmtDeleteVirtualHearings.run(String(trackedNodeId));
  for (const hearing of hearings) {
    stmtUpsertHearing.run({
      source: 'virtual',
      ...hearing,
      tracked_node_id: String(trackedNodeId),
    });
  }
});

function searchKnownNodes(query, limit = 25) {
  const trimmed = String(query || '').trim().toLowerCase();
  const clauses = [];
  const params = [];

  if (trimmed) {
    const like = `%${trimmed}%`;
    clauses.push(`
      (
        LOWER(COALESCE(nc.long_name, '')) LIKE ?
        OR LOWER(COALESCE(nc.short_name, '')) LIKE ?
        OR LOWER(nc.node_id) LIKE ?
      )
    `);
    params.push(like, like, like);
  }

  const whereClause = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  return db.prepare(`
    SELECT
      nc.node_id,
      nc.long_name,
      nc.short_name,
      nc.lat,
      nc.lon,
      nc.altitude,
      nc.last_heard,
      nc.cached_at,
      tn.label,
      tn.hex_id,
      tn.added_at,
      CASE WHEN tn.node_id IS NOT NULL THEN 1 ELSE 0 END AS is_tracked,
      CASE WHEN vn.node_id IS NOT NULL THEN 1 ELSE 0 END AS is_virtual
    FROM node_cache nc
    LEFT JOIN tracked_nodes tn ON tn.node_id = nc.node_id
    LEFT JOIN virtual_nodes vn ON vn.node_id = nc.node_id
    ${whereClause}
    ORDER BY
      is_tracked DESC,
      is_virtual DESC,
      (nc.last_heard IS NULL) ASC,
      nc.last_heard DESC,
      nc.cached_at DESC
    LIMIT ?
  `).all(...params, limit);
}

function getKnownNodes({ withLocationOnly = false, limit = 500 } = {}) {
  const clauses = [];
  const params = [];

  if (withLocationOnly) {
    clauses.push(`nc.lat IS NOT NULL AND nc.lon IS NOT NULL`);
  }

  const whereClause = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  return db.prepare(`
    SELECT
      nc.node_id,
      nc.long_name,
      nc.short_name,
      nc.lat,
      nc.lon,
      nc.altitude,
      nc.last_heard,
      nc.cached_at,
      tn.label,
      tn.hex_id,
      tn.added_at,
      CASE WHEN tn.node_id IS NOT NULL THEN 1 ELSE 0 END AS is_tracked,
      CASE WHEN vn.node_id IS NOT NULL THEN 1 ELSE 0 END AS is_virtual
    FROM node_cache nc
    LEFT JOIN tracked_nodes tn ON tn.node_id = nc.node_id
    LEFT JOIN virtual_nodes vn ON vn.node_id = nc.node_id
    ${whereClause}
    ORDER BY
      is_tracked DESC,
      is_virtual DESC,
      (nc.last_heard IS NULL) ASC,
      nc.last_heard DESC,
      nc.cached_at DESC
    LIMIT ?
  `).all(...params, limit);
}

// ─── Timeline ─────────────────────────────────────────────────────────────────
function getTimeline({ windowHours = 24, bucketSec = 3600, nodeId } = {}) {
  const conditions = nodeId ? [`tracked_node_id = ?`] : [];
  const params = nodeId ? [nodeId] : [];

  if (windowHours !== 'all') {
    const since = Math.floor(Date.now() / 1000) - windowHours * 3600;
    conditions.push(`timestamp >= ?`);
    params.push(since);
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  // Pobierz wszystkie rekordy w oknie z bucket'em czasu
  const rows = db.prepare(`
    SELECT
      CAST(timestamp / ${bucketSec} AS INTEGER) * ${bucketSec} AS bucket_ts,
      gateway_id, gateway_name, gateway_lat, gateway_lon,
      AVG(snr) as avg_snr, AVG(rssi) as avg_rssi,
      COUNT(*) as cnt
    FROM hearings
    ${whereClause}
    GROUP BY bucket_ts, gateway_id
    ORDER BY bucket_ts ASC
  `).all(...params);

  // Grupuj po bucket_ts
  const buckets = new Map();
  for (const row of rows) {
    if (!buckets.has(row.bucket_ts)) buckets.set(row.bucket_ts, []);
    buckets.get(row.bucket_ts).push(row);
  }

  const timeline = [];
  for (const [ts, gws] of buckets) {
    const validGws = gws.filter(g => g.gateway_lat != null && g.gateway_lon != null);
    if (validGws.length === 0) continue;

    // Weighted centroid dla tego bucket'a
    const totalCnt = validGws.reduce((s, g) => s + g.cnt, 0);
    const estLat = validGws.reduce((s, g) => s + g.gateway_lat * g.cnt, 0) / totalCnt;
    const estLon = validGws.reduce((s, g) => s + g.gateway_lon * g.cnt, 0) / totalCnt;

    timeline.push({
      ts,
      estimated_lat: parseFloat(estLat.toFixed(6)),
      estimated_lon: parseFloat(estLon.toFixed(6)),
      gateway_count: validGws.length,
      gateways: validGws.map(g => ({
        gateway_id: g.gateway_id,
        name: g.gateway_name || g.gateway_id,
        lat: g.gateway_lat,
        lon: g.gateway_lon,
        avg_snr: g.avg_snr,
        avg_rssi: g.avg_rssi,
        count: g.cnt,
      })),
    });
  }

  return timeline;
}

module.exports = {
  upsertHearing, upsertNode, getNode,
  getHearings, getGatewayStats, getTotalMessages,
  getHearingsInRange, getGatewayStatsInRange, getTotalMessagesInRange,
  getDataTimeRange, getTimeline,
  getTrackedNodes, addTrackedNode, removeTrackedNode, hasTrackedNode,
  getKnownNodes, searchKnownNodes,
  getVirtualNodes, getVirtualNode, hasVirtualNode, upsertVirtualNode, removeVirtualNode,
  replaceVirtualHearings,
};
