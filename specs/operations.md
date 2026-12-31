# Operations specification

## Layout on the device

```text
/opt/beacon/
  source/            program files, a Git copy when installed from one
  compose.yaml       copied from deploy/ on install and update
  .env               settings, readable by root only
  data/ storage/     state and content
  backups/ updates/  archives; status.json, update.log, data-previous/
  update.requested   written by the interface
/usr/local/bin/beacon → source/install/beacon
```

## Container

`beacon-admin:local`, built on the device. Read-only root, all capabilities dropped except `CHOWN`, `DAC_OVERRIDE` and `FOWNER`, no new privileges, limits for memory, processor, processes and logs. `/opt/beacon` is mounted at the same path inside, because Beacon passes these paths to Docker. The network `beacon` is created by the installer.

| Profile | Memory | Processors | Map threads |
| --- | --- | --- | --- |
| `pi3` | 320 MB | 1.0 | 1 |
| `pi4` | 512 MB | 1.5 | 2 |
| `generic` | 1 GB | 2.0 | 2 |

## Update

1. The interface writes `update.requested`; `beacon-update.path` starts the service. `beacon update` runs the same script.
2. The script deletes the request, takes the lock, and refuses changed program files.
3. `git pull --ff-only`, tag the current image as `previous`, build.
4. Stop, copy `data/`, start, wait up to three minutes for the health check.
5. On failure: previous commit, image and data return. The failed data is kept in `updates/data-failed`.
6. `updates/status.json` holds `state` (`running`, `success`, `failed`), `startedAt`, `finishedAt`, `message`.

`release.json` in the repository announces a version. Change it together with `VERSION`.

## Backup and restore

The scripts stop Beacon and run `maintenance.js` in a one-off container, so the archive rules are the same as in the interface: only `backup-manifest.json`, `data/` and `storage/`; regular files and folders only; replaced files go to `restore-previous/`.

## Uninstall

Removes containers labelled `beacon.managed=true`, the image, units and program files. `--purge` also deletes `/opt/beacon`. Both ask first unless `--yes` is given.
