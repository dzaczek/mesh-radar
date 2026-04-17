require('dotenv').config();
const { Command } = require('commander');
const express = require('express');
const path = require('path');
const cron = require('node-cron');

const { collect, collectMessagesForNode } = require('./collector');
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
  getTextMessagesInRange,
  getTextMessageSummary,
  getTextMessageMapPoints,
} = require('./store');
const { weightedCentroid } = require('./triangulate');
const { normalizeNodeId, toHexNodeId } = require('./node-utils');
const { getNodeDetails, getNodeWithCache, listKnownNodes, searchNodes } = require('./nodes');
const { createPanelAuthMiddleware, getAuthConfig } = require('./auth');
const { sendTextToMesh } = require('./mqtt-publisher');
const { getMeshtasticEnums } = require('./meshtastic-schema');
const { deleteVirtualNode, getVirtualNodeProfile, listVirtualNodes, saveVirtualNode } = require('./virtual-nodes');
const {
  announceVirtualNode,
  sendVirtualTextMessage,
  stopAllVirtualMqttSimulation,
  syncVirtualMqttSimulation,
} = require('./mqtt-simulator');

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

function getVirtualMqttSender(nodeId) {
  const profile = getVirtualNodeProfile(nodeId);
  if (!profile || !profile.mqtt_enabled) return null;
  return profile;
}

function buildNodeDetailResponse(nodeId, detail, virtualProfile = null) {
  const tracked = getTrackedNodes().find((entry) => String(entry.node_id) === String(nodeId));
  const cached = getNode(nodeId);
  const apiNode = detail?.api_node || null;
  const mqttSeenAt = apiNode?.mqtt_connection_state_updated_at || null;

  return {
    node_id: String(nodeId),
    hex_id: detail?.hex_id || toHexNodeId(nodeId),
    tracked_label: tracked?.label || null,
    is_virtual: Boolean(virtualProfile),
    long_name: detail?.long_name || cached?.long_name || tracked?.label || String(nodeId),
    short_name: detail?.short_name || cached?.short_name || null,
    lat: detail?.lat ?? cached?.lat ?? null,
    lon: detail?.lon ?? cached?.lon ?? null,
    altitude: detail?.altitude ?? cached?.altitude ?? null,
    last_heard: detail?.last_heard ?? cached?.last_heard ?? null,
    mqtt_direct_possible: Boolean(mqttSeenAt),
    mqtt_connection_state_updated_at: mqttSeenAt,
    api_node: apiNode,
    virtual_profile: virtualProfile,
  };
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
      mqtt_broker: process.env.MQTT_BROKER || null,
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

  app.get('/api/node-details', async (req, res) => {
    try {
      const nodeId = resolveTrackedNodeId(req.query.node_id);
      if (!nodeId) {
        res.json({ node: null });
        return;
      }

      const detail = await getNodeDetails(nodeId, {
        forceRefresh: String(req.query.refresh || '0') === '1',
      });
      const virtualProfile = getVirtualNodeProfile(nodeId);

      res.json({
        node: buildNodeDetailResponse(nodeId, detail, virtualProfile),
      });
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
      const sourceNodeId = resolveTrackedNodeId(req.body?.source_node_id || req.body?.node_id);
      if (!sourceNodeId) {
        res.status(400).json({ error: 'tracked node is required' });
        return;
      }

      const targets = normalizeTargetList(req.body?.targets);
      if (!targets.length) {
        res.status(400).json({ error: 'at least one target node is required' });
        return;
      }

      const windowParam = req.body?.window || '24h';
      const message = buildSummaryText(sourceNodeId, windowParam);
      const channel = req.body?.channel;
      if (channel != null && String(channel).trim() !== '') {
        const parsedChannel = parseInt(String(channel), 10);
        if (!Number.isInteger(parsedChannel) || parsedChannel < 0) {
          res.status(400).json({ error: 'channel must be an integer >= 0' });
          return;
        }
      }
      const virtualSender = getVirtualMqttSender(sourceNodeId);

      for (const target of targets) {
        if (virtualSender) {
          await sendVirtualTextMessage(virtualSender, { toNodeId: target, text: message, channel });
        } else {
          await sendTextToMesh({ toNodeId: target, text: message, channel });
        }
      }

      res.json({
        ok: true,
        node_id: sourceNodeId,
        source_node_id: sourceNodeId,
        sender_mode: virtualSender ? 'virtual' : 'downlink',
        targets,
        message,
        channel: channel == null || String(channel).trim() === '' ? null : parseInt(String(channel), 10),
        count: targets.length,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/mqtt/send-text', async (req, res) => {
    try {
      const text = String(req.body?.text || '').trim();
      if (!text) {
        res.status(400).json({ error: 'text is required' });
        return;
      }

      const channel = req.body?.channel;
      if (channel != null && String(channel).trim() !== '') {
        const parsedChannel = parseInt(String(channel), 10);
        if (!Number.isInteger(parsedChannel) || parsedChannel < 0) {
          res.status(400).json({ error: 'channel must be an integer >= 0' });
          return;
        }
      }

      const sourceNodeId = resolveTrackedNodeId(req.body?.source_node_id);
      const virtualSender = sourceNodeId ? getVirtualMqttSender(sourceNodeId) : null;

      if (virtualSender) {
        const targets = normalizeTargetList(req.body?.targets);
        const directTarget = normalizeNodeId(req.body?.to_node_id);
        const resolvedTargets = targets.length ? targets : (directTarget ? [directTarget] : []);
        const sendTargets = resolvedTargets.length ? resolvedTargets : [null];
        const results = [];

        for (const target of sendTargets) {
          results.push(await sendVirtualTextMessage(virtualSender, {
            toNodeId: target,
            text,
            channel,
          }));
        }

        res.json({
          ok: true,
          sender_mode: 'virtual',
          source_node_id: sourceNodeId,
          text,
          channel: channel == null || String(channel).trim() === '' ? null : parseInt(String(channel), 10),
          broadcast: !resolvedTargets.length,
          targets: resolvedTargets,
          count: results.length,
          results,
        });
        return;
      }

      const nodeId = resolveTrackedNodeId(req.body?.node_id || req.body?.to_node_id);
      if (!nodeId) {
        res.status(400).json({ error: 'tracked node is required' });
        return;
      }

      const result = await sendTextToMesh({
        toNodeId: nodeId,
        text,
        channel,
      });

      res.json({
        ok: true,
        sender_mode: 'downlink',
        to_node_id: nodeId,
        text,
        topic: result.topic,
        payload: result.payload,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/text-messages', async (req, res) => {
    try {
      const nodeId = resolveTrackedNodeId(req.query.node_id);
      const windowParam = req.query.window || '24h';
      const windowHours = parseWindowParam(windowParam);
      const refresh = String(req.query.refresh || '0') === '1';
      const limit = Math.min(parseInt(req.query.limit || '250', 10), 500);

      if (!nodeId) {
        res.json({ tracked_node_id: null, messages: [], from: 0, to: 0 });
        return;
      }

      if (refresh && !getVirtualNodeProfile(nodeId)) {
        await collectMessagesForNode(nodeId);
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const fromSec = windowHours === 'all' ? 0 : nowSec - windowHours * 3600;
      const messages = getTextMessagesInRange(fromSec, nowSec, nodeId, limit);

      res.json({
        tracked_node_id: nodeId,
        messages,
        from: fromSec,
        to: nowSec,
        time_window_hours: windowHours,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/text-messages/:messageKey/map', async (req, res) => {
    try {
      const nodeId = resolveTrackedNodeId(req.query.node_id);
      if (!nodeId) {
        res.status(400).json({ error: 'tracked node is required' });
        return;
      }

      const summary = getTextMessageSummary(nodeId, req.params.messageKey);
      if (!summary) {
        res.status(404).json({ error: 'message not found' });
        return;
      }

      const points = getTextMessageMapPoints(nodeId, req.params.messageKey);
      const sender = await getNodeDetails(nodeId);
      const recipientId = normalizeNodeId(summary.to_node_id);
      const recipient = recipientId && recipientId !== '4294967295'
        ? await getNodeDetails(recipientId)
        : null;

      res.json({
        tracked_node_id: nodeId,
        message: summary,
        sender: sender ? {
          node_id: sender.node_id,
          hex_id: sender.hex_id,
          long_name: sender.long_name,
          short_name: sender.short_name,
          lat: sender.lat,
          lon: sender.lon,
          altitude: sender.altitude,
        } : null,
        recipient: recipient ? {
          node_id: recipient.node_id,
          hex_id: recipient.hex_id,
          long_name: recipient.long_name,
          short_name: recipient.short_name,
          lat: recipient.lat,
          lon: recipient.lon,
          altitude: recipient.altitude,
        } : null,
        points,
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
      syncVirtualMqttSimulation(listVirtualNodes());
      res.json({ node });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/virtual-nodes/:nodeId/mqtt/announce', async (req, res) => {
    try {
      const node = getVirtualNodeProfile(req.params.nodeId);
      if (!node) {
        res.status(404).json({ error: 'virtual node not found' });
        return;
      }

      const result = await announceVirtualNode(node, {
        types: req.body?.types,
      });

      res.json({
        ok: true,
        node_id: node.node_id,
        ...result,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/virtual-nodes/:nodeId/mqtt/text', async (req, res) => {
    try {
      const node = getVirtualNodeProfile(req.params.nodeId);
      if (!node) {
        res.status(404).json({ error: 'virtual node not found' });
        return;
      }

      const result = await sendVirtualTextMessage(node, {
        text: req.body?.text,
        toNodeId: req.body?.to_node_id,
      });

      res.json({
        ok: true,
        node_id: node.node_id,
        ...result,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/virtual-nodes/:nodeId', (req, res) => {
    try {
      deleteVirtualNode(req.params.nodeId);
      syncVirtualMqttSimulation(listVirtualNodes());
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return app;
}

function startServer(onReady) {
  syncVirtualMqttSimulation(listVirtualNodes());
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

process.on('exit', () => {
  stopAllVirtualMqttSimulation();
});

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
