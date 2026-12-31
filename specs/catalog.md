# Catalog specification

`catalog/*.json` holds facts, not code. `loadCatalog()` validates every file at startup and refuses to start on an error, so run `node scripts/validate-catalog.mjs` after each edit.

| File | Contents |
| --- | --- |
| `services.json` | Apps |
| `setup.json` | Hardware profiles and suggestions |
| `models.json` | Suggested AI models and the embedding model |
| `curated.json` | Collections, tiers and Wikipedia editions |
| `maps.json` | World map and regions |
| `countries.json` | Countries with bounding boxes `[west, south, east, north]` |
| `conditions.json` | Health conditions and home care |
| `radio.json` | Frequencies with region and transmit rule |
| `hardware.json` | Illustrated hardware guides |
| `survival.json` | Survival guides and the supplies checklist |

## Apps

- `image` needs a fixed tag that exists for every entry in `architectures`.
- `volumes[].source` is relative to `storage/`. `purge: true` means the folder may be deleted with the app; shared content uses `false`.
- `ports[].bind` limits a port to one address. Apps without their own sign-in and with power over data must not be open to the network.
- `usb: "rtl-sdr"` gives the app the USB devices of the host. Apps with the same value never run together: starting one stops the others.
- `generatedEnv` lists variables that get a random value on the first installation: 16 characters for names that end in `PASSWORD`, 48 for other keys. `tmpfs` lists folders in memory. `defaultFiles` lists JSON settings (`path` inside one of the app's volumes, `json`) that are written before the app starts when the file is missing or empty; existing settings are kept. `starterModel` names an AI model that is downloaded and selected after the first installation.
- `piClass` is the smallest suitable board: `pi3`, `pi4` or `x86`.

## Content

ZIM addresses must be HTTPS on a Kiwix host. Prefer entries that keep existing: check with `--online` before a release.

The packs are Beacon's own selection, grouped by situation. Each has a `Pocket` and a `Full` tier, and pack ids are `<category>-<tier>`. `setup.json` recommends packs by that id; validation checks it.

## Guides

First aid guides need a public source and a `help` line; validation enforces both. Figures must match the source. Pictures live in `server/public/guides/` as our own SVG drawings with their own background, so they read in both themes.

## Health

Home care entries are written in our own words, name a public source, and always say when to get help.
