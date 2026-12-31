# Troubleshooting

Start with the status and the log:

```bash
sudo beacon status
sudo beacon logs
```

## The page does not open

- Use the full address with the port: `http://192.168.1.20:8080`.
- Check that the phone is on the same network. Guest Wi-Fi networks are usually separated.
- "This host name is not allowed" means that you opened Beacon through a name it does not know. Add it to `BEACON_ALLOWED_HOSTS`, see [Security](security.md).

## Docker is not reachable

```bash
sudo systemctl restart docker
sudo beacon restart
```

## An app does not start

Open the app page and read its log. Common causes are a port that another program uses, too little memory, or a full disk.

## A download fails

Press **Retry** on the Jobs page. Library downloads continue where they stopped. "Not enough space" counts a reserve, because a completely full disk can damage the system.

## The library shows no books

Check that Kiwix Reader is running, and press **Scan folder** under Library, Add files. A file marked as invalid is incomplete; delete it and download it again.

## The assistant is very slow or stops

The model is too large for the memory. Choose a smaller one, reduce the memory for each conversation in Settings, or press **Free memory** under Models.

## The device became slow or restarts

Check for low voltage and heat on a Raspberry Pi. The result should be `0x0`:

```bash
vcgencmd get_throttled
```

## Ask for help

**Debug report** in Settings, under Logs, saves the facts others need to help you. Addresses, names and keys are removed, but read it before you share it.
