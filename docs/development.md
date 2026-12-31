# Development

Beacon is plain JavaScript without build steps or runtime packages. You need Node.js 18.17 or newer.

## Run it without Docker

```bash
BEACON_DOCKER_MODE=simulation BEACON_HOME=./var node server/src/index.js
```

In PowerShell:

```powershell
$env:BEACON_DOCKER_MODE='simulation'; $env:BEACON_HOME='./var'; node server/src/index.js
```

Open `http://localhost:8080`. The setup code is printed in the terminal. Apps are simulated; no containers start.

## Check your changes

```bash
node scripts/test.mjs
node scripts/check.mjs
node scripts/validate-catalog.mjs
bash scripts/check-shell.sh
```

`node scripts/validate-catalog.mjs --online` also asks the registries whether every image exists for its processor types, and whether every library file can be downloaded.

## Where things are

| Folder | Contents |
| --- | --- |
| `server/src` | The server |
| `server/public` | The interface |
| `server/test` | Tests |
| `catalog` | Apps, content, maps, models, conditions |
| `deploy`, `install` | Container image, services and host scripts |
| `docs` | These pages |
| `specs` | Technical specifications |

The [API](api.md) can be used from other programs.

## Rules

- **No runtime packages.** The server uses only what Node.js includes.
- **No shell strings.** Programs start with a list of arguments, never with text built from user input.
- **Check every input.** File names, folders and addresses go through the helpers in `server/src/util.js`.
- **State through `JsonStore`.** It writes a temporary file and renames it, so that a power cut cannot damage it.
- **Escape in the interface.** Text from users or the API uses `textContent` or `esc()`.
- **Small boards first.** Stream large files, keep little in memory and run at most two jobs at once.
- **ARM64 and x86-64.** Every app image lists the processors it supports.
- **Simulation stays equal.** Changes in `server/src/docker.js` also apply to the simulated mode.
- **English and plain words** in the interface, the documentation and the comments.
- **Keep the documentation current.** A change in behavior updates `docs/` and `specs/` as well.
