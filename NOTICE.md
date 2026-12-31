# Notice

Beacon is original, independently written software under the MIT License (see `LICENSE`).

Names such as Kiwix, Kolibri, Ollama, Qdrant, Jellyfin, Vaultwarden, Raspberry Pi and all other product names belong to their owners. Beacon is not affiliated with or endorsed by any of them.

## Included components

| Component | Location | License |
| --- | --- | --- |
| MapLibre GL JS | `server/public/vendor/maplibre-gl.*` | BSD-3-Clause |
| PMTiles JS | `server/public/vendor/pmtiles.js` | BSD-3-Clause |
| Noto Sans map fonts | `server/public/map-assets/fonts/` | SIL Open Font License 1.1 |
| Protomaps map symbols | `server/public/map-assets/sprites/` | MIT, derived from `tangrams/icons` |

The full license texts are in `LICENSES.md`. The container image adds Node.js, the Docker command-line client (Apache-2.0), go-pmtiles (BSD-3-Clause) and Debian packages.

## Apps and content

Apps are downloaded from their publishers to the owner's device and keep their own licenses. So do library files, AI models and map data (© OpenStreetMap contributors, ODbL). Beacon does not distribute them. Details are in `docs/third-party.md`.
