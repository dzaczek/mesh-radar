require('dotenv').config();
const { Command } = require('commander');
const express = require('express');
const path = require('path');
const cron = require('node-cron');

const { collect } = require('./collector');
const { startMqttListener } = require('./mqtt-collector');
const {
  getGatewayStats,
  getTotalMessages,
  getTimeline,
  getHearingsInRange,
  getGatewayStatsInRange,
  getTotalMessagesInRange,
  getDataTimeRange,
  getTrackedNodes,
  addTrackedNode,
  removeTrackedNode,
  getNode,
} = require('./store');
const { weightedCentroid } = require('./triangulate');
const { normalizeNodeId, toHexNodeId } = require('./node-utils');
const { getNodeWithCache, listKnownNodes, searchNodes } = require('./nodes');
const { createPanelAuthMiddleware, getAuthConfig } = require('./auth');
const { sendTextToMesh } = require('./mqtt-publisher');
const { getMeshtasticEnums } = require('./meshtastic-schema');
const { deleteVirtualNode, listVirtualNodes, saveVirtualNode } = require('./virtual-nodes');

const PORT = parseInt(process.env.WEB_PORT || '3000', 10);
const POLL_INTERVAL = parseInt(process.env.POLL_INTERVAL_MINUTES || '15', 10);

const program = new Command();

program
  .name('meshtastic-tracker')
  .description('Track Meshtastic nodes, triangulate hearing points, and publish summaries')
  .version('1.0.0');

program
  .command('collect')
  .description('One-shot collection from API into SQLite')
  .action(async () => {
    try {
      const count = await collect();
      console.log(`[DONE] Collected ${count} new records`);
      process.exit(0);
    } catch (err) {
      console.error('[ERROR]', err.message);
      process.exit(1);
    }
  });

program
  .command('export')
  .description('Export triangulated data to GeoJSON')
  .option('--format <fmt>', 'Export format', 'geojson')
  .option('--window <w>', 'Time window (24h, 7d, 30d, all)', '24h')
  .option('--node <id>', 'Tracked node ID to export')
  .action((opts) => {
    const nodeId = resolveTrackedNodeId(opts.node);
    if (!nodeId) {
      console.error('[ERROR] No tracked nodes configured');
      process.exit(1);
    }

    const windowHours = parseWindowParam(opts.window);
    const gateways = getGatewayStats(windowHours, nodeId);
    const result = weightedCentroid(gateways);

    if (opts.format !== 'geojson') {
      console.error('[ERROR] Unsupported format:', opts.format);
      process.exit(1);
    }

    const features = [];

    if (result) {
      features.push({
        type: 'Feature',
        geometry: {
          type: 'Point',
          coordinates: [result.estimated_position.lon, result.estimated_position.lat],
        },
        properties: {
          type: 'estimated_position',
          tracked_node_id: nodeId,
          confidence_radius_km: result.estimated_position.confidence_radius_km,
        },
      });

      for (const gateway of result.gateways) {
        features.push({
          type: 'Feature',
          geometry: {
            type: 'Point',
            coordinates: [gateway.lon, gateway.lat],
          },
          properties: {
            type: 'gateway',
            node_id: gateway.node_id,
            name: gateway.name,
            hearing_count: gateway.hearing_count,
            last_heard: gateway.last_heard,
            weight: gateway.weight,
          },
        });
      }
    }

    console.log(JSON.stringify({ type: 'FeatureCollection', features }, null, 2));
  });

function resolveTrackedNodeId(requestedNodeId) {
  const requested = normalizeNodeId(requestedNodeId);
  if (requested) return requested;

  const firstTracked = getTrackedNodes()[0];
  return firstTracked ? String(firstTracked.node_id) : null;
}

function getTrackedNodeMeta(nodeId) {
  const tracked = getTrackedNodes().find((entry) => String(entry.node_id) === String(nodeId));
  const cached = getNode(nodeId);

  return {
    tracked,
    cached,
    name: tracked?.label || cached?.long_name || cached?.short_name || String(nodeId),
  };
}

function buildEmptyMainResponse(nodeId, windowHours) {
  return {
    tracked_node_id: nodeId,
    estimated_position: null,
    gateways: [],
    total_messages: 0,
    time_window_hours: windowHours,
    collected_at: Math.floor(Date.now() / 1000),
  };
}

function buildSummaryText(nodeId, windowParam = '24h') {
  const windowHours = parseWindowParam(windowParam);
  const gateways = getGatewayStats(windowHours, nodeId);
  const totalMessages = getTotalMessages(windowHours, nodeId);
  const triangulated = weightedCentroid(gateways);
  const meta = getTrackedNodeMeta(nodeId);
  const label = String(meta.name).slice(0, 24);

  if (triangulated?.estimated_position) {
    const pos = triangulated.estimated_position;
    return [
      `Radar ${label}`,
      `${pos.lat.toFixed(4)},${pos.lon.toFixed(4)}`,
      `r${pos.confidence_radius_km.toFixed(1)}km`,
      `gw:${triangulated.gateways.length}`,
      `msg:${totalMessages}`,
    ].join(' | ');
  }

  if (meta.cached?.lat != null && meta.cached?.lon != null) {
    return [
      `Radar ${label}`,
      `last:${Number(meta.cached.lat).toFixed(4)},${Number(meta.cached.lon).toFixed(4)}`,
      `gw:${gateways.length}`,
      `msg:${totalMessages}`,
    ].join(' | ');
  }

  return [
    `Radar ${label}`,
    'no-fix',
    `gw:${gateways.length}`,
    `msg:${totalMessages}`,
  ].join(' | ');
}

function normalizeTargetList(value) {
  if (Array.isArray(value)) {
    return value.map(normalizeNodeId).filter(Boolean);
  }

  if (typeof value === 'string') {
    return value
      .split(',')
      .map((item) => normalizeNodeId(item))
      .filter(Boolean);
  }

  return [];
}

function createServer() {
  const app = express();
  const panelAuth = createPanelAuthMiddleware();

  app.use(panelAuth);
  app.use(express.json({ limit: '256kb' }));
  app.use(express.static(path.join(__dirname, '..', 'web')));

  app.get('/api/config', (_req, res) => {
    res.json({
      auth: getAuthConfig(),
      mqtt_publish_enabled: Boolean(
        process.env.MQTT_PUBLISH_TOPIC && process.env.MQTT_PUBLISH_FROM_NODE_ID
      ),
      mqtt_publish_from_node_id: process.env.MQTT_PUBLISH_FROM_NODE_ID || null,
    });
  });

  app.get('/api/nodes', (_req, res) => {
    try {
      const virtualIds = new Set(listVirtualNodes().map((node) => node.node_id));
      const nodes = getTrackedNodes().map((node) => {
        const cached = getNode(node.node_id);
        return {
          ...node,
          is_virtual: virtualIds.has(node.node_id),
          hex_id: node.hex_id || toHexNodeId(node.node_id),
          long_name: cached?.long_name || node.label || node.node_id,
          short_name: cached?.short_name || null,
          lat: cached?.lat ?? null,
          lon: cached?.lon ?? null,
          last_heard: cached?.last_heard ?? null,
        };
      });

      res.json({ nodes });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/node-search', async (req, res) => {
    try {
      const limit = Math.min(parseInt(req.query.limit || '25', 10), 100);
      const nodes = await searchNodes(req.query.q || '', { limit });
      res.json({ nodes });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/known-nodes', (req, res) => {
    try {
      const limit = Math.min(parseInt(req.query.limit || '500', 10), 2000);
      const withLocationOnly = String(req.query.with_location || '1') !== '0';
      const nodes = listKnownNodes({ withLocationOnly, limit });
      res.json({ nodes });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/nodes', async (req, res) => {
    try {
      const nodeId = normalizeNodeId(req.body?.node_id);
      const label = String(req.body?.label || '').trim() || null;

      if (!nodeId) {
        res.status(400).json({ error: 'node_id required' });
        return;
      }

      const nodeInfo = await getNodeWithCache(nodeId, { forceRefresh: true });

      addTrackedNode({
        node_id: nodeId,
        label: label || nodeInfo?.long_name || nodeInfo?.short_name || nodeId,
        hex_id: toHexNodeId(nodeId),
      });

      const cached = getNode(nodeId);
      res.json({
        node_id: nodeId,
        label: label || cached?.long_name || cached?.short_name || nodeId,
        hex_id: toHexNodeId(nodeId),
        long_name: cached?.long_name || nodeInfo?.long_name || null,
        short_name: cached?.short_name || nodeInfo?.short_name || null,
        lat: cached?.lat ?? nodeInfo?.lat ?? null,
        lon: cached?.lon ?? nodeInfo?.lon ?? null,
        last_heard: cached?.last_heard ?? nodeInfo?.last_heard ?? null,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/nodes/:nodeId', (req, res) => {
    try {
      const nodeId = normalizeNodeId(req.params.nodeId);
      if (!nodeId) {
        res.status(400).json({ error: 'invalid node id' });
        return;
      }

      removeTrackedNode(nodeId);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/mqtt/send-summary', async (req, res) => {
    try {
      const nodeId = resolveTrackedNodeId(req.body?.node_id);
      if (!nodeId) {
        res.status(400).json({ error: 'tracked node is required' });
        return;
      }

      const targets = normalizeTargetList(req.body?.targets);
      if (!targets.length) {
        res.status(400).json({ error: 'at least one target node is required' });
        return;
      }

      const windowParam = req.body?.window || '24h';
      const message = buildSummaryText(nodeId, windowParam);

      for (const target of targets) {
        await sendTextToMesh({ toNodeId: target, text: message });
      }

      res.json({
        ok: true,
        node_id: nodeId,
        targets,
        message,
        count: targets.length,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/chart-data', (req, res) => {
    try {
      const nodeId = resolveTrackedNodeId(req.query.node_id);
      const windowParam = req.query.window || '24h';
      const windowHours = parseWindowParam(windowParam);

      if (!nodeId) {
        res.json({ tracked_node_id: null, hearings: [], time_range: null });
        return;
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const fromSec = windowHours === 'all' ? 0 : nowSec - windowHours * 3600;
      const hearings = getHearingsInRange(fromSec, nowSec, nodeId);
      const timeRange = getDataTimeRange(nodeId);
      res.json({ tracked_node_id: nodeId, hearings, time_range: timeRange });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/range-data', (req, res) => {
    try {
      const nodeId = resolveTrackedNodeId(req.query.node_id);
      const fromSec = parseInt(req.query.from || '0', 10) || 0;
      const toSec = parseInt(req.query.to || `${Math.floor(Date.now() / 1000)}`, 10);
      const snrWeight = parseFloat(req.query.snr_weight || '1.0');
      const minHearings = parseInt(req.query.min_hearings || '1', 10);

      if (!nodeId) {
        res.json({
          tracked_node_id: null,
          estimated_position: null,
          gateways: [],
          total_messages: 0,
          from: fromSec,
          to: toSec,
        });
        return;
      }

      const gateways = getGatewayStatsInRange(fromSec, toSec, nodeId)
        .filter((gateway) => gateway.hearing_count >= minHearings);
      const total = getTotalMessagesInRange(fromSec, toSec, nodeId);
      const result = weightedCentroid(gateways, { snrWeight });

      res.json({
        tracked_node_id: nodeId,
        estimated_position: result?.estimated_position || null,
        gateways: result?.gateways || [],
        total_messages: total,
        from: fromSec,
        to: toSec,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/timeline', (req, res) => {
    try {
      const nodeId = resolveTrackedNodeId(req.query.node_id);
      const windowParam = req.query.window || '24h';
      const windowHours = parseWindowParam(windowParam);
      const bucketParam = parseInt(req.query.bucket || '3600', 10);

      if (!nodeId) {
        res.json({ tracked_node_id: null, timeline: [], bucket_sec: bucketParam, time_window_hours: windowHours });
        return;
      }

      const timeline = getTimeline({ windowHours, bucketSec: bucketParam, nodeId });
      res.json({ tracked_node_id: nodeId, timeline, bucket_sec: bucketParam, time_window_hours: windowHours });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/data', (req, res) => {
    try {
      const nodeId = resolveTrackedNodeId(req.query.node_id);
      const windowParam = req.query.window || '24h';
      const windowHours = parseWindowParam(windowParam);

      if (!nodeId) {
        res.json(buildEmptyMainResponse(null, windowHours));
        return;
      }

      const gateways = getGatewayStats(windowHours, nodeId);
      const totalMessages = getTotalMessages(windowHours, nodeId);
      const triangResult = weightedCentroid(gateways);

      res.json({
        tracked_node_id: nodeId,
        estimated_position: triangResult ? triangResult.estimated_position : null,
        gateways: triangResult ? triangResult.gateways : [],
        total_messages: totalMessages,
        time_window_hours: windowHours,
        collected_at: Math.floor(Date.now() / 1000),
      });
    } catch (err) {
      console.error('[API ERROR]', err.message);
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/meshtastic-enums', async (_req, res) => {
    try {
      res.json(await getMeshtasticEnums());
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/virtual-nodes', (_req, res) => {
    try {
      res.json({ nodes: listVirtualNodes() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/virtual-nodes', async (req, res) => {
    try {
      const node = await saveVirtualNode(req.body || {});
      res.json({ node });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/virtual-nodes/:nodeId', (req, res) => {
    try {
      deleteVirtualNode(req.params.nodeId);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return app;
}

function startServer(onReady) {
  const app = createServer();
  const server = app.listen(PORT, () => {
    console.log(`[INFO] Web UI available at http://localhost:${PORT}`);
    if (onReady) onReady();
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[ERROR] Port ${PORT} is already in use. Change WEB_PORT or stop the other process.`);
    } else {
      console.error('[ERROR] Server:', err.message);
    }
    process.exit(1);
  });

  return server;
}

program
  .command('serve')
  .description(`Run the web UI on localhost:${PORT}`)
  .action(async () => {
    startServer();
  });

program
  .command('mqtt-listen')
  .description('Listen for live MQTT hearing events for all tracked nodes')
  .action(async () => {
    console.log('[INFO] Starting MQTT listener...');
    await startMqttListener();
    process.on('SIGINT', () => {
      console.log('\n[INFO] Stopping MQTT listener...');
      process.exit(0);
    });
  });

program
  .command('watch')
  .description(`Collect every ${POLL_INTERVAL} min + MQTT live + serve web UI`)
  .option('--no-mqtt', 'Disable MQTT listener')
  .action(async (opts) => {
    startServer();

    console.log('[INFO] First API collection...');
    try {
      await collect();
    } catch (err) {
      console.error('[ERROR] collect:', err.message);
    }

    const cronExpr = `*/${POLL_INTERVAL} * * * *`;
    console.log(`[INFO] API schedule: every ${POLL_INTERVAL} min`);
    cron.schedule(cronExpr, async () => {
      try {
        const count = await collect();
        if (count > 0) console.log(`[CRON] +${count} new API records`);
      } catch (err) {
        console.error('[ERROR] Cron collect:', err.message);
      }
    });

    if (opts.mqtt !== false) {
      console.log('[INFO] Starting MQTT listener...');
      startMqttListener().catch((err) => {
        console.error('[MQTT] Failed to start:', err.message);
      });
    }
  });

function parseWindowParam(value) {
  if (!value || value === 'all') return 'all';
  const match = String(value).match(/^(\d+)(h|d)$/);
  if (!match) return 24;
  const amount = parseInt(match[1], 10);
  return match[2] === 'd' ? amount * 24 : amount;
}

program.parse(process.argv);
