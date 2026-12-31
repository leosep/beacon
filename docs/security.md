# Security

Beacon is made for a home, school or other **trusted local network**. Do not open its ports to the internet. For access from outside, use a VPN.

## What is protected

- One administrator password protects settings, apps, documents, chats, maps and search.
- After 10 wrong attempts a device has to wait 15 minutes. Sessions end after 7 days without use and always after 30 days.
- Installed apps are listed on the front page for everyone on the network. You can turn this off in Settings.
- Map files can be read without the password. They contain public map data, not your markers.

## Know the limits

- **The administrator controls the whole device.** Beacon manages containers through Docker, which has the same power as root. Protect the password accordingly.
- **Without HTTPS, others on the network could read traffic**, including the password. Use a Wi-Fi password you trust, or turn HTTPS on.
- **Every app has its own security.** Set a password in each app that offers one.
- Data on the disk is not encrypted. Someone who takes the card can read it.

## Turn on HTTPS

Put a certificate and its key in `/opt/beacon/tls`, then add to `/opt/beacon/.env`:

```text
BEACON_TLS_CERT=/opt/beacon/tls/cert.pem
BEACON_TLS_KEY=/opt/beacon/tls/key.pem
```

Run `sudo beacon restart`. The apps on other ports are not affected.

## Other options in .env

| Setting | Purpose |
| --- | --- |
| `BEACON_BIND` | Listen on one address only, for example `127.0.0.1` behind a proxy |
| `BEACON_ALLOWED_HOSTS` | Extra host names, needed when you use your own public domain name |
| `BEACON_TRUST_PROXY=1` | Trust the client address sent by your own reverse proxy |

## Forgotten password

```bash
sudo beacon reset-password
```

This signs everyone out and prints a new setup code. Your content is not touched.

## What Beacon contacts

Only what you ask for: container registries, Kiwix, Protomaps, openFDA, the Ollama library, sources you add, and the file that announces new versions. To show whether the internet is available, it also makes a small request from time to time. There is no telemetry.
