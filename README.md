# Beacon Knowledge Server

**Offline knowledge, always on.**

Beacon turns a Raspberry Pi or a small Linux computer into a knowledge server for a home, classroom, clinic, ship or workshop. Phones and laptops on the same network open it in a browser. After the first setup it needs no internet and no cloud account.

## What you get

| | |
| --- | --- |
| **Library** | Wikipedia, medical guides, repair manuals and courses, read offline with Kiwix |
| **Search** | One search over articles, your documents and map markers |
| **AI assistant** | Private chat with local models, answers from your own documents with sources |
| **Maps** | The world, any country or area, with your own markers |
| **Health reference** | Medicine labels, comparison and home care |
| **Survival** | First aid, water, food and disaster guides, supplies with expiry dates, a printable family plan and calculators |
| **Radio** | Listen with an RTL-SDR stick, frequency guide, antenna calculator and log |
| **Hardware guides** | Illustrated setup of routers, batteries, solar panels, radios and more |
| **Apps** | 20 apps in one click: courses, notes, PDF tools, e-books, passwords, inventory, media, mesh radio and more, plus your own containers |
| **Upkeep** | Backups, automatic updates that can go back, benchmark, logs |

## Screenshots

The yellow notice appears because most of them were taken in the demonstration mode.

![Dashboard](.github/screenshots/dashboard.jpg)

| | |
| --- | --- |
| **Apps**<br>![Apps](.github/screenshots/apps.jpg) | **Library**<br>![Library](.github/screenshots/library.jpg) |
| **Survival guides**<br>![Survival guides](.github/screenshots/survival.jpg) | **Radio frequencies**<br>![Radio frequencies](.github/screenshots/radio.jpg) |
| **Hardware guides**<br>![Hardware guides](.github/screenshots/hardware.jpg) | **Offline maps**<br>![Offline maps](.github/screenshots/maps.jpg) |

## Install

| | |
| --- | --- |
| **Computer** | Raspberry Pi 3 or 4, or any 64-bit PC (Intel, AMD or ARM) |
| **System** | 64-bit Raspberry Pi OS, Debian or Ubuntu. 32-bit systems do not work |
| **Free space** | 3 GB for Beacon, plus the content you choose |
| **Internet** | Only to install and to download content |

Run this on that computer:

```bash
sudo apt update && sudo apt install -y git curl
git clone https://github.com/leosep/beacon.git
cd beacon
sudo bash install/install_beacon.sh --install-docker
```

`--install-docker` installs Docker only when it is missing. Add `--swap` on boards with 1 GB of memory. The installation takes 10 to 20 minutes on a Raspberry Pi.

At the end the installer prints an **address** and a **setup code**. Open the address in a browser on the same network, enter the code and choose a password. A short wizard then installs your first apps and library packs.

Afterwards, manage the device with:

```bash
sudo beacon status
sudo beacon update
sudo beacon backup --full
sudo beacon --help
```

Read the [getting started guide](docs/getting-started.md) and the [Raspberry Pi guide](docs/raspberry-pi.md).

> Beacon is made for a trusted local network. Do not expose it to the internet. See [Security](docs/security.md).

## Try it without Docker

With Node.js 18.17 or newer, on any system:

```bash
BEACON_DOCKER_MODE=simulation BEACON_HOME=./var node server/src/index.js
```

```powershell
$env:BEACON_DOCKER_MODE='simulation'; $env:BEACON_HOME='./var'; node server/src/index.js
```

Open <http://localhost:8080> and use the setup code from the terminal. Apps are only simulated in this mode.

## How it works

```text
browser ──► beacon_admin (Node.js, no runtime packages)
              ├─ interface and API on port 8080
              ├─ state in JSON files, downloads as background jobs
              └─ Docker ──► Kiwix, Ollama, Qdrant, Kolibri, … on the network "beacon"
```

Everything is in `/opt/beacon`: state, content and backups.

## State of the project

Beacon is young. This is what has been tested:

| | |
| --- | --- |
| **Raspberry Pi 4** | Installation, upgrade, power loss during an install, backup and restore, library with search, maps and a real RTL-SDR receiver, on 64-bit Raspberry Pi OS with 1 GB of memory and an 8 GB card. Also with the internet cut |
| **Apps on that board** | Kiwix Reader, Small AI Assistant, Document Index, CyberChef, Notes, Kolibri, File Browser, IT Tools, Meshtastic Web, MeshCore Web, Homebox and Vaultwarden: installed, opened, restarted and removed. Radio Receiver and Aircraft Map: installed and running |
| **PC (x86-64)** | Every change is installed on a clean Ubuntu system by the [automatic tests](.github/workflows/test.yml) |
| **Not tested yet** | Raspberry Pi 3, graphics cards, AI Assistant, Stirling PDF, Calibre Web, Jellyfin, Translator and Whiteboard on real hardware |

Please [open an issue](https://github.com/leosep/beacon/issues) if something fails, with the output of `sudo beacon status`.

## Documentation

- [Apps](docs/apps.md), [library](docs/library.md), [AI](docs/ai.md), [maps](docs/maps.md), [health](docs/health.md), [survival](docs/survival.md), [radio](docs/radio.md), [hardware](docs/hardware.md), [backup](docs/backup-restore.md), [updates](docs/updates.md), [troubleshooting](docs/troubleshooting.md), [questions](docs/faq.md)
- [Contributing](CONTRIBUTING.md), [development](docs/development.md), [API](docs/api.md), [specifications](specs/architecture.md)
- [Roadmap](docs/roadmap.md): radio, alerts, power monitoring and other ideas for hard times

## License

[MIT](LICENSE). Other software and content keep their own licenses, see [NOTICE.md](NOTICE.md).
