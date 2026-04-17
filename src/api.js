require('dotenv').config();
const axios = require('axios');

const BASE_URL = process.env.API_BASE_URL || 'https://meshtastic.liamcottle.net/api/v1';

const client = axios.create({
  baseURL: BASE_URL,
  timeout: 15000,
  headers: { 'Accept': 'application/json' },
});

// Pobierz wszystkie wiadomości od danego node'a z paginacją kursorową
async function fetchAllMessages(fromNodeId) {
  const messages = [];
  let lastId = null;

  while (true) {
    const params = {
      from: fromNodeId,
      count: 100,
      order: 'asc',
    };
    if (lastId !== null) {
      params.last_id = lastId;
    }

    const resp = await client.get('/text-messages', { params });
    const data = resp.data;
    const items = Array.isArray(data) ? data : (data.text_messages || data.messages || data.data || []);

    if (!items || items.length === 0) break;

    messages.push(...items);
    lastId = items[items.length - 1].id;

    if (items.length < 100) break;
  }

  return messages;
}

// Pobierz info o konkretnym node
async function fetchNode(nodeId) {
  const resp = await client.get(`/nodes/${nodeId}`);
  return resp.data;
}

// Pobierz sąsiadów node'a (bezpośrednie połączenia RF)
async function fetchNeighbours(nodeId) {
  try {
    const resp = await client.get(`/nodes/${nodeId}/neighbours`);
    const data = resp.data;
    return Array.isArray(data) ? data : (data.neighbours || data.data || []);
  } catch (err) {
    if (err.response && err.response.status === 404) return [];
    throw err;
  }
}

// Pobierz historię pozycji
async function fetchPositionHistory(nodeId, timeFromMs, timeToMs) {
  const params = {};
  if (timeFromMs) params.time_from = timeFromMs;
  if (timeToMs) params.time_to = timeToMs;
  const resp = await client.get(`/nodes/${nodeId}/position-history`, { params });
  const data = resp.data;
  return Array.isArray(data) ? data : (data.positions || data.data || []);
}

module.exports = { fetchAllMessages, fetchNode, fetchNeighbours, fetchPositionHistory };
