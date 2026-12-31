# Product specification

Beacon gives a household, classroom, clinic or workshop access to knowledge and tools when there is no internet, from one low-cost computer.

## Users

- **Administrator**: installs, chooses content, holds the only password.
- **Visitor**: on the same network, opens installed apps without signing in.

## Requirements

| Area | Requirement |
| --- | --- |
| Platform | Raspberry Pi 3/4 (64-bit) and Linux on arm64 or amd64; 32-bit refused |
| Offline | Everything installed works without internet; the interface loads nothing from other hosts |
| Apps | Install, start, stop, update with return to the previous version, remove; custom containers and link tiles |
| Library | Curated collections, Wikipedia editions, catalog search, uploads, other sources, verified and resumable downloads, new editions |
| Search | One query over articles, books, documents and markers |
| AI | Local or remote models, documents with sources, clear fallback without a model |
| Maps | World, regions, countries and free areas; markers in layers; GeoJSON |
| Health | Drug labels, comparison, conditions, home care; every page says it is not medical advice |
| Operations | Backup, restore, updates, benchmark, logs, redacted debug report |

## Out of scope

Exposure to the internet, multiple Beacon users, route planning, telemetry. Ideas for later are in `docs/roadmap.md`.
