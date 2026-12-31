# Raspberry Pi guide

Beacon supports the Raspberry Pi 3 and 4 with a **64-bit** operating system. 32-bit systems are refused by the installer.

## Prepare the card or disk

1. Write **Raspberry Pi OS Lite (64-bit)** with Raspberry Pi Imager. Set a user, a password and your network in its settings.
2. Prefer a USB SSD. A memory card works but is slower and wears out sooner.
3. Start the board, update it and install Git:

```bash
sudo apt update && sudo apt full-upgrade -y && sudo apt install -y git curl
```

Then follow [Getting started](getting-started.md). An 8 GB card is enough for Beacon, the radio and small library packs; use 32 GB or more for Wikipedia and maps.

## What each board can do

| Board | Works well | Avoid |
| --- | --- | --- |
| Pi 3, 1 GB | Library, maps, notes, CyberChef | AI models, Jellyfin, Kolibri, Stirling PDF |
| Pi 4, 2 GB | The above plus one medium app | AI models above 1B |
| Pi 4, 4 GB | The above plus small AI models | Several heavy apps at once |
| Pi 4, 8 GB | Most apps, 3B AI models | Video transcoding |

Install on a Pi 3 with swap enabled:

```bash
sudo bash install/install_beacon.sh --profile pi3 --swap
```

## Memory limits

Raspberry Pi OS ships with memory limits for containers turned off. The installer warns you about it. To turn them on, add this to the end of the single line in `/boot/firmware/cmdline.txt` and restart:

```text
cgroup_enable=memory cgroup_memory=1
```

## Power and clock

- Use the official power supply. Low voltage causes random failures and damaged files.
- Shut down with `sudo poweroff` before you cut the power.
- A Raspberry Pi has no battery clock. After a long time without internet its date can be wrong, which affects certificates and backup names. A small clock module solves this.

## A fixed address

Reserve the device's address in your router so that it does not change. You can also try `http://<hostname>.local:8080`, which works on most phones and computers.
