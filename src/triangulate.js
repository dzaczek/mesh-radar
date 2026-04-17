// Oblicza szacowaną pozycję na podstawie danych z gatewayów

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Weighted Centroid Triangulation
// gateways: [{ node_id, lat, lon, hearing_count, last_heard, avg_snr, avg_rssi, ... }]
function weightedCentroid(gateways, opts = {}) {
  const snrWeight = opts.snrWeight ?? 1.0;
  const valid = gateways.filter(g => g.gateway_lat != null && g.gateway_lon != null);

  if (valid.length === 0) {
    return null;
  }

  // Waga = liczba nasłuchań; jeśli dostępne SNR, wzmocnij wagę
  const weighted = valid.map(g => {
    let weight = g.hearing_count || 1;
    // Opcjonalne wzmocnienie przez SNR (wyższe SNR = bliżej = wyższa waga)
    if (snrWeight > 0 && g.avg_snr != null && g.avg_snr > -20) {
      const snrBoost = Math.max(0, g.avg_snr + 20) / 20;
      weight *= (1 + snrBoost * snrWeight);
    }
    return { ...g, weight };
  });

  const totalWeight = weighted.reduce((sum, g) => sum + g.weight, 0);

  const estimatedLat = weighted.reduce((sum, g) => sum + g.gateway_lat * g.weight, 0) / totalWeight;
  const estimatedLon = weighted.reduce((sum, g) => sum + g.gateway_lon * g.weight, 0) / totalWeight;

  // Confidence radius = średnia ważona odległości od centroidu
  const confidenceRadiusKm = weighted.reduce((sum, g) => {
    const dist = haversineKm(estimatedLat, estimatedLon, g.gateway_lat, g.gateway_lon);
    return sum + dist * g.weight;
  }, 0) / totalWeight;

  // Normalizuj wagi do 0..1
  const normalizedGateways = weighted.map(g => ({
    node_id: g.gateway_id,
    name: g.gateway_name || g.gateway_id,
    lat: g.gateway_lat,
    lon: g.gateway_lon,
    hearing_count: g.hearing_count,
    last_heard: g.last_heard,
    avg_snr: g.avg_snr,
    avg_rssi: g.avg_rssi,
    weight: parseFloat((g.weight / totalWeight).toFixed(4)),
  }));

  return {
    estimated_position: {
      lat: parseFloat(estimatedLat.toFixed(6)),
      lon: parseFloat(estimatedLon.toFixed(6)),
      confidence_radius_km: parseFloat(confidenceRadiusKm.toFixed(3)),
    },
    gateways: normalizedGateways,
  };
}

module.exports = { weightedCentroid, haversineKm };
