# Testing specification

## Automatic

```bash
node scripts/test.mjs
node scripts/check.mjs
node scripts/validate-catalog.mjs
bash scripts/check-shell.sh
```

Tests need no Docker, network or Raspberry Pi. They use temporary folders, simulated Docker and injected `fetch`. A fixed bug gets a test.

## Before a release

- `node scripts/validate-catalog.mjs --online`
- Every page in simulation mode, wide and at 375 px, without console errors.

## On real hardware

These steps cannot be automated here. Record the result in the release notes.

1. Install on a clean 64-bit Raspberry Pi OS, on a Pi 3 and a Pi 4, and on x86-64.
2. Set the password, finish the wizard, install Kiwix, read a book from a phone.
3. Prepare the world map and one country.
4. Pull a model and ask about an uploaded document.
5. Create a full backup, restore it, and compare.
6. Update from the interface. Then publish a version that fails on a test branch, and check that the old one returns.
7. Cut the power during a download; it must continue.
8. Disconnect the internet and repeat steps 2 to 4.
9. Uninstall without `--purge`, install again, and find the content.
