require('dotenv').config();
const mqtt = require('mqtt');

const MQTT_BROKER = process.env.MQTT_BROKER || 'mqtt://mqtt.meshtastic.org';
const MQTT_USERNAME = process.env.MQTT_USERNAME || '';
const MQTT_PASSWORD = process.env.MQTT_PASSWORD || '';
const MQTT_PUBLISH_TOPIC = process.env.MQTT_PUBLISH_TOPIC || '';
const MQTT_PUBLISH_FROM_NODE_ID = process.env.MQTT_PUBLISH_FROM_NODE_ID || '';
const MQTT_PUBLISH_CHANNEL = process.env.MQTT_PUBLISH_CHANNEL || '';

function createClient() {
  return mqtt.connect(MQTT_BROKER, {
    username: MQTT_USERNAME,
    password: MQTT_PASSWORD,
    clientId: `mesh-radar-pub-${Math.random().toString(16).slice(2, 8)}`,
    reconnectPeriod: 0,
    connectTimeout: 15000,
  });
}

function publishJsonMessage(topic, message) {
  return new Promise((resolve, reject) => {
    const client = createClient();

    client.once('connect', () => {
      client.publish(topic, JSON.stringify(message), { qos: 0 }, (err) => {
        client.end(true);
        if (err) reject(err);
        else resolve();
      });
    });

    client.once('error', (err) => {
      client.end(true);
      reject(err);
    });
  });
}

async function sendTextToMesh({ toNodeId, text, fromNodeId, channel }) {
  if (!MQTT_PUBLISH_TOPIC) {
    throw new Error('MQTT_PUBLISH_TOPIC is not configured');
  }

  const senderId = String(fromNodeId || MQTT_PUBLISH_FROM_NODE_ID || '').trim();
  if (!senderId) {
    throw new Error('MQTT_PUBLISH_FROM_NODE_ID is not configured');
  }

  const payload = {
    from: parseInt(senderId, 10),
    type: 'sendtext',
    payload: String(text || ''),
  };

  if (toNodeId) payload.to = parseInt(String(toNodeId), 10);
  if (channel != null && String(channel).trim() !== '') {
    payload.channel = parseInt(String(channel), 10);
  } else if (MQTT_PUBLISH_CHANNEL) {
    payload.channel = parseInt(MQTT_PUBLISH_CHANNEL, 10);
  }

  await publishJsonMessage(MQTT_PUBLISH_TOPIC, payload);
  return { topic: MQTT_PUBLISH_TOPIC, payload };
}

module.exports = {
  sendTextToMesh,
};
