# Roadmap

Ideas for making Beacon more useful when the internet, the power grid or normal services are not there. **Nothing on this page is available yet.** It records what we want to build, so the order may change.

Every addition has to keep the rules Beacon already follows: it works without internet, it runs on a Raspberry Pi where possible, and it says clearly what it cannot do.

## Radio and communications

- **Frequency guide by country.** The built-in guide covers regions; exact national rules are still missing.
- **APRS and packet radio.** Show nearby stations, positions and short messages on the offline map.
- **Mesh radio, better integrated.** Build on the Meshtastic and MeshCore apps already on the Apps page: node positions on the map, message history and simple alerts.
- **Digital modes.** Guides, and later tools, for sending text and forms over HF radio.

Listening is generally allowed, but transmitting usually needs a licence. Any transmit feature will explain this and stay off by default.

## Alerts, weather and hazards

- Receive digital weather and emergency broadcasts by radio, and show them on the dashboard.
- Local weather station support, with trends for pressure, wind and rain.
- Store official alerts whenever a connection is available, so the latest ones stay readable offline.
- Environmental sensors: air quality, carbon monoxide, radiation, water level.
- Sun, moon and tide tables calculated on the device.

## Power

- Battery and solar monitoring, with an estimate of the remaining running time.
- A low-power mode that stops heavy apps and shuts down safely before the battery is empty.
- A calculator for cable thickness.

## Medical and first aid

- Pictures for every first aid step, and guides for children and babies.
- Private health cards for each person: allergies, medicines, blood type and contacts.
- Reminders on the dashboard before medicines expire.
- Reference tables for vital signs, each with its published source.

## Food, water and supplies

- Planting calendar by climate zone, seed saving and food preservation.
- Barcode scanning from a phone, without an online lookup.

## Community and coordination

- Local messaging and a notice board for everyone on the network, with no accounts outside the device.
- Shared task lists, watch rotas and a missing-person register.
- Printable versions of the most important guides.
- Reader accounts, so that children or guests can use the library without administrator access.

## Navigation

- Offline routing for walking, cycling and driving.
- Elevation, contour lines and water sources on the map.
- GPS receiver support, track recording and printable map sheets.

## Resilience

- Copy content directly from one Beacon to another over the local network or a USB drive.
- A Wi-Fi access point mode that is set up from the browser. The hardware guide explains how to do it by hand.
- Regular integrity checks of stored files, and a second drive kept in sync.
- A ready-to-flash image and a rescue mode for a damaged card.
- Speech input and read-aloud for people who cannot read a screen.

## Suggested order

1. Wi-Fi access point and content sharing between devices.
2. Power monitoring and low-power mode.
3. Mesh integration.
4. Weather, sensors and offline routing.
