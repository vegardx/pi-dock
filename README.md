# @vegardx/pi-dock

Below-input live session deck and full-screen viewport switcher for Pi.

## What it does

- Renders active background sessions, workflows, and session tasks cleanly below the Pi prompt.
- Keeps `main` as a first-class session entry so switching between `main` and any subagent or workflow is symmetric.
- Press `↓` from the bottom of the input box to step into the deck (`↑` or `Esc` returns to the prompt; `Enter` switches viewports).
- Connects sibling Pi extensions (`@vegardx/pi-subagent`, `@vegardx/pi-workflow`, `@vegardx/pi-tasks`) over a versioned `pi.events` protocol with zero hard dependencies.

## Usage

Install as a Pi package in `~/.config/pi/agent/settings.json` (`packages`).
Extensions register providers via `@vegardx/pi-dock/protocol`.

Optional placement setting in `settings.json`:

```json
{
  "extensionConfig": {
    "pi-dock": {
      "placement": "afterFooter"
    }
  }
}
```

- `"afterFooter"` (default): renders after the footer when the active footer attaches via `pi-dock:v1:footer-attach`, falling back to `belowEditor` otherwise.
- `"beforeFooter"`: renders in `belowEditor`, directly between the input box and the footer.
