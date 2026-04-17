# Mesh Radar

Mesh Radar is a small Meshtastic dashboard for collecting hearing data, triangulating likely position, browsing known nodes, and managing local virtual nodes.

## Features

- Track any number of nodes from the UI
- Search nodes by ID or cached name and add them to tracking
- Live map + timeline + triangulation from API and MQTT data
- Password protection for the panel with HTTP Basic Auth
- MQTT downlink action to send the current node summary to selected destination nodes
- Virtual node editor with custom Meshtastic hardware type, role, channels, position, synthetic observed nodes, and Meshtastic MQTT simulation
- Docker Compose startup with optional Cloudflare Tunnel profile

## Quick start

1. Copy `.env.example` to `.env`
2. Fill in the values you need, especially:
   - `PANEL_PASSWORD` if the panel should be protected
   - `MQTT_PUBLISH_TOPIC` and `MQTT_PUBLISH_FROM_NODE_ID` if you want MQTT downlink
   - `MQTT_USERNAME` and `MQTT_PASSWORD` if your broker requires auth
   - `CF_TUNNEL_TOKEN` if you want to expose the app through Cloudflare Tunnel
3. Install and run:

```bash
npm install
npm run watch
```

Open `http://localhost:3000`.

## Minimal `.env`

If you just want the panel locally with password protection:

```env
WEB_PORT=3000
PANEL_USERNAME=admin
PANEL_PASSWORD=change-me
```

If you also want MQTT summary sending from the UI, add:

```env
MQTT_PUBLISH_TOPIC=msh/US/2/json/mqtt
MQTT_PUBLISH_FROM_NODE_ID=123456789
MQTT_PUBLISH_CHANNEL=0
```

Virtual nodes do not need extra env vars. They are configured directly in the web UI and use the same `MQTT_BROKER` / `MQTT_USERNAME` / `MQTT_PASSWORD` settings as the listener.

## Docker

Run the app:

```bash
docker compose up --build
```

Run the app with Cloudflare Tunnel:

```bash
docker compose --profile tunnel up --build
```

The tunnel service uses `CF_TUNNEL_TOKEN`.

## Notes

- The app starts with no tracked node configured.
- Local DB files are stored in `data/`.
- Meshtastic hardware / role / channel option lists for virtual nodes are loaded from the official Meshtastic protobuf definitions.
- MQTT simulation for virtual nodes publishes Meshtastic-compatible `nodeinfo`, `position`, `mapreport`, status and text packets as that virtual node identity only.
