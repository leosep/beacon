# Security specification

## Assumptions

The network is mostly trusted, the internet is not. The administrator has the power of root through the Docker socket, so protecting the session is the central goal.

## Threats and controls

| Threat | Control |
| --- | --- |
| Someone claims a new device | Setup code from the device's terminal |
| Password guessing | scrypt, 10 attempts in 15 minutes per client, limited parallel hashing |
| Stolen session | Only token hashes are stored; 7 days idle, 30 days total; a password change ends other sessions |
| Cross-site requests | Bearer token instead of cookies, so other sites cannot send it |
| DNS rebinding | Host header must be an address, a local name or listed in `BEACON_ALLOWED_HOSTS` |
| Script injection | `esc()` or `textContent`; policy allows scripts from the same origin only |
| Path traversal | `resolveInside`, `safeFilename`, fixed lists |
| Requests to internal services | Addresses are resolved and checked, on each redirect as well; sources added by the administrator may be on the local network |
| Command injection | Argument arrays; names and tags are validated |
| Manipulated archives | Listing is checked before extraction; no links, devices or outside paths |
| Memory exhaustion | Limits for bodies, PDF expansion, passages and parallel uploads |
| Manipulated downloads | Published SHA-256 for ZIM files |

## Accepted risks

- HTTP by default: certificates for local addresses cause browser warnings that teach people to ignore them. HTTPS is available.
- Apps have their own security. The portal only lists them.
- The admin container can control the host through Docker.
- Updates trust the project repository over HTTPS; they are not signed.
- Data is not encrypted at rest.

## USB receivers

Radio apps from the catalog get `/dev/bus/usb` and a device rule for major number 189, which covers every USB device but nothing else. They are never privileged. Custom apps cannot ask for this. The OpenWebRX+ administrator password is random for each installation and visible only to signed-in users.
