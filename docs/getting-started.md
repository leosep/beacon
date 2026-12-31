# Getting started

Beacon runs on one small computer. Phones, tablets and laptops on the same network open it in a browser; nothing has to be installed on them.

## What you need

- A Raspberry Pi 3 or 4 with a 64-bit system, or any 64-bit Linux computer (ARM64 or x86-64).
- Internet during installation and while you download content. After that, Beacon works without it.
- At least 3 GB of free space for Beacon itself, plus room for the content you choose. A later upgrade needs 1 GB, and removes leftovers of earlier Docker builds when there is less.

## Install

On the device that will run Beacon:

```bash
git clone https://github.com/leosep/beacon.git
cd beacon
sudo bash install/install_beacon.sh --install-docker
```

If Git is missing, run `sudo apt update && sudo apt install -y git curl` first. `--install-docker` downloads and runs Docker's official installation script, and does nothing when Docker is already there. Add `--swap` on boards with 1 GB of memory. See [Raspberry Pi guide](raspberry-pi.md) for board-specific advice.

The installer builds Beacon on the device, which takes 10 to 20 minutes on a Raspberry Pi. At the end it prints the address and a **setup code**.

## First visit

1. Open the printed address, for example `http://192.168.1.20:8080`.
2. Enter the setup code and choose the administrator password. The code proves that you have access to the device, so nobody else on the network can claim it first.
3. Follow the setup wizard: confirm the hardware profile, then choose apps and library packs.
4. Watch the downloads on the Jobs page. You can close the browser; they continue.

Lost the code? Run `sudo beacon setup-code` on the device.

## Before you go offline

- Install the **Kiwix Reader** app and download the packs you need.
- Prepare the world map and your own [country or area](maps.md).
- Download the [medicine reference](health.md).
- Pull an AI model if the device has enough memory.
- Create a full [backup](backup-restore.md) on another disk.
- Disconnect the internet and try everything once.

## People without the password

Anyone on the network can open the installed apps from the front page without signing in. Everything that changes Beacon, and also search, maps, health and the AI assistant, needs the password. You can turn the open front page off in Settings, under Security.
