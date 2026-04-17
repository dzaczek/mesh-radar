function normalizeNodeId(value) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;

  if (raw.startsWith('!')) {
    const parsed = parseInt(raw.slice(1), 16);
    return Number.isNaN(parsed) ? null : String(parsed);
  }

  const parsed = parseInt(raw, 10);
  return Number.isNaN(parsed) ? null : String(parsed);
}

function toHexNodeId(value) {
  const normalized = normalizeNodeId(value);
  if (!normalized) return null;
  return `!${parseInt(normalized, 10).toString(16)}`;
}

function normalizeCoordinate(value) {
  if (value == null) return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.abs(num) > 180 ? num / 1e7 : num;
}

module.exports = {
  normalizeNodeId,
  normalizeCoordinate,
  toHexNodeId,
};
