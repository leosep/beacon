# Radio

Beacon can use an **RTL-SDR**, an inexpensive USB radio receiver, to hear broadcast, aircraft, ships, amateurs and weather satellites. It only listens; it cannot transmit.

The frequency guide, the antenna calculator and the log work without a receiver.

## Get the receiver ready

1. Plug it into a USB port, ideally with a short extension cable, and connect the antenna.
2. The system often takes the stick for a TV tuner. Free it once:

```bash
sudo beacon radio-setup
```

3. Open **Radio** in Beacon. It should say that the receiver is ready.

## Two apps, one receiver

| App | What it does |
| --- | --- |
| Radio Receiver | Tune and listen in the browser. The admin password is on the Radio page. |
| Aircraft Map | Shows aircraft within range. Enter the antenna position first. |

A receiver serves one app at a time, so starting one stops the other.

Everyone on your network can open both apps without a password. The background map of Aircraft Map comes from the internet; without it you still see aircraft, distances and the list.

Install the apps while there is internet. Together they need about 2 GB. On a small memory card, install only the one you need.

## Bands

The list at the right of Radio Receiver changes the band: FM radio, aviation, marine, weather, amateur, walkie-talkies and CB. The receiver hears about 2.4 MHz at a time; the arrows at the ends of the frequency scale move that window.

There is one receiver, so changing the band changes it for everyone who is listening. Add or edit bands in the settings of Radio Receiver, with the admin password.

## What it can hear

A basic RTL-SDR covers about 24 to 1766 MHz. Medium wave, shortwave and the lower amateur bands need a model or adapter made for them. The frequency guide marks these channels.

Rules for listening and transmitting differ by country.

## Problems

- **"Client address banned":** an older installation blocks devices that change bands quickly. Press **Stop** and then **Start** on the Radio page. If it returns, turn off the bot ban in the settings of Radio Receiver.
- **No receiver found:** try another USB port and a stronger power supply.
- **Used as a TV tuner:** run `sudo beacon radio-setup`. If it asks for a restart, restart the device.
- **The app stops at once:** open its page in Beacon and read the log. "Device or resource busy" means that another program is using the stick.
- **Only noise:** try a strong FM station first, then a better place for the antenna.
