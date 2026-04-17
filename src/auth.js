const crypto = require('crypto');

const PANEL_USERNAME = process.env.PANEL_USERNAME || 'admin';
const PANEL_PASSWORD = process.env.PANEL_PASSWORD || '';

function safeEqual(left, right) {
  const leftBuf = Buffer.from(String(left));
  const rightBuf = Buffer.from(String(right));

  if (leftBuf.length !== rightBuf.length) return false;
  return crypto.timingSafeEqual(leftBuf, rightBuf);
}

function decodeBasicAuth(header) {
  if (!header || !header.startsWith('Basic ')) return null;

  try {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx < 0) return null;

    return {
      username: decoded.slice(0, idx),
      password: decoded.slice(idx + 1),
    };
  } catch (err) {
    return null;
  }
}

function createPanelAuthMiddleware() {
  if (!PANEL_PASSWORD) {
    return (_req, _res, next) => next();
  }

  return (req, res, next) => {
    const credentials = decodeBasicAuth(req.headers.authorization);
    const usernameOk = credentials && safeEqual(credentials.username, PANEL_USERNAME);
    const passwordOk = credentials && safeEqual(credentials.password, PANEL_PASSWORD);

    if (usernameOk && passwordOk) {
      next();
      return;
    }

    res.setHeader('WWW-Authenticate', 'Basic realm="Mesh Radar"');
    res.status(401).send('Authentication required');
  };
}

function getAuthConfig() {
  return {
    enabled: Boolean(PANEL_PASSWORD),
    username: PANEL_USERNAME,
  };
}

module.exports = {
  createPanelAuthMiddleware,
  getAuthConfig,
};
