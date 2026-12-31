# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Beacon uses [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-27

First public release.

### Added

- Administrator password with setup code, and an optional public list of installed apps.
- 20 apps installed with one click, custom containers and link tiles, and updates that return to the previous version on failure.
- Library: collections, Wikipedia, Kiwix catalog, uploads, additional sources, new editions, verified and resumable downloads.
- One search over articles, books, documents and map markers.
- A small AI assistant for devices with 1 GB of memory, which brings its own model.
- AI assistant with local or remote models, documents with sources, images, and a search fallback without a model.
- Offline maps for the world, regions, countries and any area, with marker layers and GeoJSON.
- Health reference with drug labels, comparison, conditions and home care.
- Benchmark, background jobs, backup and restore, automatic updates, redacted debug report, HTTP API with an OpenAPI description.
- Installer, updater, backup, restore and uninstall scripts, and the `beacon` command.

### Known limitations

- Tested on a Raspberry Pi 4 with 1 GB of memory. The installation on x86-64 is checked automatically. Raspberry Pi 3 is not tested yet.
- Text extraction from PDF files is basic, and scanned pages need OCR first.
- Graphics acceleration supports NVIDIA only.
