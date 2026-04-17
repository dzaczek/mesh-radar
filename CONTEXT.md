# Mesh Radar Context

## Purpose

Mesh Radar collects Meshtastic hearing data, stores it in SQLite, and visualizes approximate node position using weighted centroid triangulation.

## Runtime model

- `src/collector.js`: polls the HTTP API for tracked nodes
- `src/mqtt-collector.js`: listens for live MQTT hearing events
- `src/store.js`: persists hearings, cached nodes, tracked nodes, and virtual nodes
- `src/index.js`: CLI entry point and Express API
- `web/`: static frontend with map, timeline, search, MQTT summary, and virtual node editor

## Data sources

- HTTP API for node details and hearing history
- Meshtastic MQTT for live hearing updates
- Local virtual node profiles for synthetic nodes and custom observations

## Public release notes

- No tracked node is hardcoded into the application
- Local secrets and databases are expected to stay outside version control
- `.env.example` is the publishable template
