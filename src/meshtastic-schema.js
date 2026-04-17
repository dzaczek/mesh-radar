const https = require('https');

const PROTO_URLS = {
  mesh: 'https://raw.githubusercontent.com/meshtastic/protobufs/master/meshtastic/mesh.proto',
  config: 'https://raw.githubusercontent.com/meshtastic/protobufs/master/meshtastic/config.proto',
  channel: 'https://raw.githubusercontent.com/meshtastic/protobufs/master/meshtastic/channel.proto',
};

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

let cache = null;
let cacheAt = 0;

function fetchText(url) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      if (res.statusCode && res.statusCode >= 400) {
        reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        res.resume();
        return;
      }

      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve(data));
    }).on('error', reject);
  });
}

function extractEnum(protoText, enumName) {
  const marker = `enum ${enumName} {`;
  const start = protoText.indexOf(marker);
  if (start < 0) return [];

  let index = start + marker.length;
  let depth = 1;
  let body = '';

  while (index < protoText.length && depth > 0) {
    const char = protoText[index++];
    if (char === '{') depth += 1;
    if (char === '}') depth -= 1;
    if (depth > 0) body += char;
  }

  return body
    .split('\n')
    .map((line) => line.replace(/\/\*.*?\*\//g, '').replace(/\/\/.*$/g, '').trim())
    .filter((line) => line && /^[A-Z0-9_]+ *=/.test(line))
    .map((line) => {
      const match = line.match(/^([A-Z0-9_]+)\s*=\s*([0-9xXa-fA-F]+)/);
      return match ? { name: match[1], number: match[2] } : null;
    })
    .filter(Boolean);
}

function formatLabel(name) {
  return String(name)
    .replaceAll('_', ' ')
    .replace(/\b([A-Z]+)\b/g, (token) => token)
    .trim();
}

function toOptions(entries) {
  return entries.map((entry) => ({
    value: entry.name,
    label: formatLabel(entry.name),
    number: entry.number,
  }));
}

async function loadEnums() {
  const [meshProto, configProto, channelProto] = await Promise.all([
    fetchText(PROTO_URLS.mesh),
    fetchText(PROTO_URLS.config),
    fetchText(PROTO_URLS.channel),
  ]);

  return {
    hardware_models: toOptions(extractEnum(meshProto, 'HardwareModel')),
    device_roles: toOptions(extractEnum(configProto, 'Role')),
    region_codes: toOptions(extractEnum(configProto, 'RegionCode')),
    modem_presets: toOptions(extractEnum(configProto, 'ModemPreset')),
    channel_roles: toOptions(extractEnum(channelProto, 'Role')),
  };
}

async function getMeshtasticEnums() {
  const now = Date.now();
  if (cache && now - cacheAt < CACHE_TTL_MS) {
    return cache;
  }

  cache = await loadEnums();
  cacheAt = now;
  return cache;
}

module.exports = {
  getMeshtasticEnums,
};
