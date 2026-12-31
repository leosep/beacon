# Contributing

Bug reports, fixes, translations of the guides and new catalog entries are welcome.

## Report a problem

Open an issue with what you did, what you expected and what happened. Add the output of `sudo beacon status`, the board or computer, and the system version. **Debug report** in Settings, under Logs, collects the rest; read it before you share it.

Security problems go to a private advisory instead, see [SECURITY.md](SECURITY.md).

## Change something

1. Run Beacon without Docker, as described in the [README](README.md#try-it-without-docker).
2. Make the change, with a test when it fixes a fault.
3. Run the checks:

```bash
node scripts/test.mjs
node scripts/check.mjs
node scripts/validate-catalog.mjs
bash scripts/check-shell.sh
```

4. Open a pull request that explains why the change is useful.

The rules of the code are in the [development guide](docs/development.md#rules).

## Only your own work

Write text, code and drawings yourself. Do not copy them from other projects or websites, even from similar ones, and do not adapt their wording. Facts are fine, with a link to the source. Contributions are published under the [MIT License](LICENSE).
