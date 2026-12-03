# Sunrise Lights for Homebridge

A wake-up light for Philips Hue bulbs. At the time you choose, the lights come on dark blue at 1%, then fade through dark red, orange and yellow to white at full brightness over the duration you choose. Each alarm repeats on the weekdays you pick, and HomeKit gets switches to arm it, skip the next one, or start a sunrise now.

The plugin talks to the Hue bridge directly over its local API (CLIP v2), so bulbs that are paired to HomeKit through the Hue bridge stay exactly as they are. Nothing goes through the cloud.

## How it works

| Time (30 min example) | Colour | Brightness |
| --- | --- | --- |
| 0% (06:30) | Dark blue | 1% |
| 25% (06:37:30) | Dark red | 3% |
| 50% (06:45) | Orange | 12% |
| 75% (06:52:30) | Yellow | 40% |
| 100% (07:00) | White, 4000 K by default | 100% by default |

- Every 10 seconds the plugin sends each light its next point on the curve, with a transition that lasts until the next one, so the bulbs fade smoothly. A 30-minute sunrise on 3 bulbs is about 0.3 commands a second, far below what the bridge allows.
- Colour moves in a straight line in CIE xy between the points above, the same path a Hue bulb takes during a transition. Brightness rises slowly at first, as a real sunrise does.
- The last command switches each bulb to colour-temperature mode at the final white, as if you had switched it on in the Home app.
- White ambiance bulbs can't show blue or red, so they hold their warmest white for the first half and then move to the final white. White-only bulbs follow the brightness. On/off-only lights switch on at the end.

**Manual changes win.** If someone switches a light off, or changes its brightness or colour during a sunrise (Home app, Hue app, a dimmer switch), the plugin stops controlling that light and carries on with the others. Switching all of them off ends the sunrise. The plugin sees this on the bridge's event stream.

**Lights that are already on** at the start time are left alone by default (each alarm can take them over instead).

**Restarts.** If Homebridge restarts during a sunrise, the sunrise carries on from where the curve is now. If Homebridge was down at the start time and comes back during the sunrise, it starts late, at the curve's current point.

**Times** are local wall-clock times in Homebridge's time zone (the `TZ` environment variable in Docker).

## HomeKit switches

Each alarm adds three switches. For an alarm named Bedroom sunrise:

| Switch | On | Off |
| --- | --- | --- |
| Bedroom sunrise | Armed for its weekdays | No sunrises until it's turned back on (turning it off also stops a scheduled sunrise in progress) |
| Skip next Bedroom sunrise | The next scheduled sunrise is skipped, then the switch turns itself off | Normal schedule |
| Bedroom sunrise now | Starts a full sunrise from now, on all of the alarm's lights, and stays on while any sunrise runs | Stops the sunrise and leaves the lights where they are |

The switches keep their state across restarts. Because "… now" is an ordinary switch, a Home automation or a Shortcuts automation (for example when your iPhone alarm goes off) can start a sunrise too.

## Install

Requirements: Homebridge 1.8 or later (2.x works), Node.js 20, 22 or 24, and a Hue bridge (the square v2 bridge or the Bridge Pro) that Homebridge can reach on TCP port 443.

Install from GitHub with npm, into the folder where Homebridge keeps its plugins. In the official Docker image that is `/homebridge`:

```sh
npm --prefix /homebridge install https://codeload.github.com/asclepiadae/homebridge-sunrise-lights/tar.gz/refs/heads/main
```

Then restart Homebridge. Running the plugin as a child bridge is recommended.

## Set up

1. Open the plugin's settings in the Homebridge UI.
2. Enter the Hue bridge's address (for example `hue.iot` or its IP address), press the round link button on the bridge, then press **Pair with Hue bridge** within 30 seconds. The plugin gets its own application key and remembers the bridge's certificate; later connections must present the same certificate.
3. Add an alarm: name, start time, duration, weekdays, and tick the lights (grouped by Hue room).
4. Press **Save** and restart Homebridge (or the child bridge).

## Config reference

The settings page writes this for you. For reference:

```json
{
  "platform": "SunriseLights",
  "name": "Sunrise Lights",
  "bridge": {
    "host": "hue.iot",
    "applicationKey": "<set by pairing>",
    "certificateSha256": "<set by pairing>"
  },
  "alarms": [
    {
      "name": "Bedroom sunrise",
      "startTime": "06:30",
      "durationMinutes": 30,
      "days": ["mon", "tue", "wed", "thu", "fri"],
      "lights": ["<Hue light id>", "<Hue light id>"],
      "endColorTemperatureK": 4000,
      "endBrightness": 100,
      "ifAlreadyOn": "skip"
    }
  ],
  "tickSeconds": 10
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `alarms[].startTime` | | 24-hour `HH:MM`, when the lights come on dark blue |
| `alarms[].durationMinutes` | 30 | 1 to 180 |
| `alarms[].days` | | Any of `mon` … `sun`. With none, only the "… now" switch starts it |
| `alarms[].lights` | | Hue light ids (CLIP v2), chosen on the settings page |
| `alarms[].endColorTemperatureK` | 4000 | Final white, 2000 to 6500 K |
| `alarms[].endBrightness` | 100 | Final brightness, % |
| `alarms[].ifAlreadyOn` | `skip` | `skip` leaves a light that is already on alone; `takeover` fades it too |
| `tickSeconds` | 10 | How often each light gets its next point, 2 to 60 |
| `dryRun` | `false` | Log the light commands instead of sending them |
| `keyframes` | | A custom colour curve, see below |

### Custom colour curve

`keyframes` replaces the default dark blue, dark red, orange, yellow points. Each has a position (`at`, % of the duration, below 100), a CIE 1931 colour (`x`, `y`) and a `brightness` in %. The curve always ends at each alarm's final white and brightness. The default curve is:

```json
"keyframes": [
  { "at": 0, "x": 0.1532, "y": 0.0475, "brightness": 1 },
  { "at": 25, "x": 0.6915, "y": 0.3083, "brightness": 3 },
  { "at": 50, "x": 0.564, "y": 0.39, "brightness": 12 },
  { "at": 75, "x": 0.444, "y": 0.461, "brightness": 40 }
]
```

Colours outside a bulb's gamut are moved to the nearest colour it can show.

## Development

```sh
npm install
npm test            # unit tests, including a fake Hue bridge over HTTPS
npm run typecheck   # JSDoc types checked by TypeScript
node test/fake-bridge.js   # a fake bridge to point a test Homebridge at
```

The code is plain JavaScript (ES modules) with JSDoc types, so the repository installs straight from GitHub without a build step.

## License

MIT
