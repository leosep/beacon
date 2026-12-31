# Interface specification

- Works from 320 px width, with keyboard only, and in light and dark themes. No request leaves the device.
- Plain, calm English. Errors say what happened and what to do.
- Anything that deletes or replaces asks first and says what is lost.
- Text from the API goes through `esc()` before `innerHTML`. Rendered Markdown escapes HTML first.
- Long work shows progress and continues without the browser.

| Route | Page |
| --- | --- |
| `#/dashboard` | State, search, shortcuts |
| `#/apps`, `#/app/:id` | Apps |
| `#/library` | Installed, collections, explorer, Wikipedia, updates, files and sources |
| `#/search` | One search over everything |
| `#/ai` | Chat, models, documents |
| `#/maps` | Maps and markers |
| `#/survival` | Guides, supplies, family plan, calculators |
| `#/radio` | Receiver and radio apps, frequencies, antenna calculator, log |
| `#/hardware` | Illustrated hardware guides |
| `#/health` | Medicines, comparison, conditions, home care |
| `#/jobs`, `#/benchmark` | Background work and speed |
| `#/settings` | General, AI assistant, security, updates, backups, logs |
| `#/docs`, `#/api` | Guides and API list |

Before sign-in, only the login form and, if allowed, the list of running apps are visible.
