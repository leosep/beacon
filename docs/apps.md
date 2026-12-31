# Apps

Beacon installs apps as containers. Beacon checks space, memory, ports and processor type before it installs anything.

| App | What it does | Port | Memory (MB) | Smallest board |
| --- | --- | --- | --- | --- |
| Kiwix Reader | Opens the encyclopedias, manuals and websites that you download, on any device. | 8090 | 128 | Pi 3 |
| Document Index | Vector index used by the AI Assistant for retrieval-augmented answers. | internal | 256 | Pi 4 |
| AI Assistant | Ask questions to a language model on this device, also about your own documents. | internal | 2048 | Pi 4 |
| Small AI Assistant | A very small assistant for devices with 1 GB of memory. It answers simple questions and often makes mistakes. | internal | 448 | Pi 3 |
| CyberChef | A visual workbench for encoding, encryption, hashing and data analysis. | 8100 | 128 | Pi 3 |
| Notes | Markdown notes stored as plain files on your device. | 8200 | 128 | Pi 3 |
| Kolibri Courses | Interactive courses, exercises and progress tracking for learners of every age. | 8310, 8311 | 512 | Pi 4 |
| Stirling PDF | Merge, split, compress, convert and sign PDF files without sending them anywhere. | 8400 | 512 | Pi 4 |
| File Browser | Browse, upload and organize the files stored on your Beacon. | 8410 | 128 | Pi 3 |
| Calibre Web | A clean web library for your EPUB and PDF book collection. | 8420 | 512 | Pi 4 |
| IT Tools | Everyday developer utilities: tokens, hashes, encoders, converters and formatters. | 8430 | 64 | Pi 3 |
| Whiteboard | A hand-drawn-style virtual whiteboard for diagrams and sketches. | 8440 | 128 | x86-64 only |
| Radio Receiver | Tune and listen to a USB radio receiver from any browser. | 8510 | 384 | Pi 4 |
| Aircraft Map | Receive the positions that aircraft broadcast, without sending anything to tracking websites. | 8520 | 192 | Pi 3 |
| Meshtastic Web | Configure and monitor Meshtastic LoRa mesh radios from a browser. | 8450 | 128 | Pi 3 |
| MeshCore Web | Browser client for MeshCore LoRa mesh radios, served over local HTTPS. | 8500 | 64 | Pi 3 |
| Homebox | Keep an inventory of tools, supplies, documents and where to find them. | 8470 | 128 | Pi 3 |
| Vaultwarden | A lightweight Bitwarden-compatible password vault hosted on your own network. | 8480 | 256 | Pi 4 |
| Jellyfin | Stream your own films, series, music and photos across the local network. | 8490 | 2048 | Pi 4 |
| Translator | Translate text and documents between languages without sending them anywhere. | 8460 | 2048 | Pi 4 |

## Things to know

- **File Browser** creates the user `admin` with a random password on its first start and prints it once in the app's log. Open the app page in Beacon, read the log, sign in and change it.
- **Vaultwarden** and **MeshCore Web** use a certificate that Beacon creates, so browsers warn you once. Create your Vaultwarden account immediately and then turn sign-ups off.
- **Translator** downloads its language models on the first start, which needs internet and several minutes. Do this before you go offline.
- **AI Assistant** answers only inside the device. Its port is not open to the network, because it has no password of its own.
- **Radio Receiver** and **Aircraft Map** need an RTL-SDR stick and take turns with it. See [Radio](radio.md).
- **Whiteboard** is published for x86-64 only and is hidden on a Raspberry Pi.

Each app has its own accounts and its own security. The Beacon password does not protect them.

## Updates

Beacon looks for newer versions that exist for your processor. If a new version does not start, the previous one is put back. See [Updates](updates.md).

## Your own apps

**Custom app** runs any container image. For safety, its folders are limited to that app's own space inside Beacon's storage, and it cannot use privileged mode. Only run images you trust.

**Link tile** adds a shortcut to another page or device on your network.

## Remove an app

Uninstalling frees the space of the program and keeps the app's files, unless you choose to delete them too.

## If the power fails during an install

Beacon continues the installation when it starts again. If it is interrupted a second time, the app shows an error and waits for you to press Install.
