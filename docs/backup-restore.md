# Backup and restore

A backup is one `.tar.gz` file in `/opt/beacon/backups`.

| | Settings backup | Full backup |
| --- | --- | --- |
| Settings, app list, markers, chats | Yes | Yes |
| Library, maps, documents, app data | No | Yes |
| AI models and search index | No | No, download or rebuild them |
| Administrator password | No | No, it belongs to the device |

## Create a backup

In Settings, under Backups. For a full backup, choose to stop the apps while it runs, so that their databases are copied in a consistent state.

On the device you can also use:

```bash
sudo beacon backup --full
```

This stops Beacon itself while it works, but not the apps.

**Copy backups to another disk.** A backup on the same card is lost with the card. Backups contain private data, so store them encrypted or locked away.

## Restore

Choose Restore next to a backup in Settings, or run:

```bash
sudo beacon restore beacon-backup-20270101-120000.tar.gz
```

Beacon checks the archive, saves the current settings, and moves the current files to `/opt/beacon/restore-previous`. Delete that folder when you are sure that everything works. Uploads in the browser are limited to 64 MB; copy larger files to the backups folder.

## Move to a new device

Install Beacon there, create a password, copy the backup to `/opt/beacon/backups`, restore it, and install the AI models again.
