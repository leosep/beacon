# Updates

Nothing is updated automatically until you turn it on in Settings, under Updates. There you also choose the hours.

| | What happens |
| --- | --- |
| Apps | The new version replaces the old one. If it does not start, the old one returns. |
| Library files | The new edition is downloaded and verified before the old file is removed. |
| Beacon | Minor versions only. A larger step always waits for you. |

## Update Beacon

Press **Update Beacon** in Settings, or run on the device:

```bash
sudo beacon update
```

The device downloads the newest version, builds it and restarts. This takes 10 to 20 minutes on a Raspberry Pi. If the new version does not start, the previous program and its settings are put back. The log is in `/opt/beacon/updates/update.log`.

## Update without internet

Building needs internet. A device that is always offline keeps its version; connect it for a while to update.

## If you copied Beacon without Git

`beacon update` then only rebuilds the version you have. Download the new release and run in its folder:

```bash
sudo bash install/install_beacon.sh --upgrade
```
