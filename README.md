# Sunrise Lights for Homebridge

A wake-up light for Philips Hue bulbs. At the time you choose, the lights come on deep red at 1%, then rise through salmon-orange and neutral white to a cool white at full brightness over the duration you choose. Each alarm repeats on the weekdays you pick, and HomeKit gets switches to arm it, skip the next one, or start a sunrise now.

The plugin talks to the Hue bridge directly over its local API (CLIP v2), so bulbs that are paired to HomeKit through the Hue bridge stay exactly as they are. Nothing goes through the cloud.

## How it works

| Phase | Time (30 min example) | Colour | Brightness |
| --- | --- | --- | --- |
| Ignition | 0 to 25% (06:30 to 06:37:30) | Deep red-brown (RGB 68, 28, 0) | 1% to 25% |
| Dawn | 25 to 50% (06:37:30 to 06:45) | Salmon-orange (RGB 160, 85, 68) | to 51% |
| Rise | 50 to 75% (06:45 to 06:52:30) | Neutral white, 4239 K | to 75% |
| Peak | 75 to 100% (06:52:30 to 07:00) | Cool white, 4500 K by default | to 100% by default |

The curve follows the sunrise automation shared on the Home Assistant forum, [I made an artificial sunrise that uses science to help wake me up in the morning](https://community.home-assistant.io/t/i-made-an-artificial-sunrise-that-uses-science-to-help-wake-me-up-in-the-morning/985287):

- **Red first.** Long-wavelength red and amber light (over 600 nm) barely registers with melanopsin, the receptor in the eye that tracks time of day, so the first phases wake you gently without cutting melatonin short and leaving you groggy.
- **Cool white last.** The thread ends at blue-enriched 6500 K, which the same receptors (most sensitive around 480 nm) respond to most, to suppress melatonin and set off the cortisol awakening response. The plugin's default final white is a slightly warmer 4500 K; set it to 6500 K for the thread's ending.
- **Even steps.** Brightness rises in steady steps alongside colour temperature, so the dawn looks even rather than a sudden glare.
- **Timing.** The thread starts the lights an hour before the alarm with a 40-minute ramp, so they sit at full brightness for the last 20 minutes. To do the same, set the start time an hour before you get up and the duration to 40 minutes.

How the plugin follows it:

- Every 10 seconds the plugin sends each light its next point on the curve, with a transition that lasts until the next one, so the bulbs fade smoothly. A sunrise on 3 bulbs is about 0.3 commands a second, far below what the bridge allows.
- Up to the neutral white, colour moves in a straight line in CIE xy, the same path a Hue bulb takes during a transition. From the neutral white on, colour bulbs are in colour-temperature mode (as the thread's automation switches to Kelvin), and the white moves evenly in mirek to the final white, as if you had set it in the Home app.
- The steps follow each alarm's final white and brightness: with a lower final brightness they are scaled down to match, and with a final white warmer than 4239 K the Rise phase goes to the final white instead, so the light only ever gets brighter and cooler.
- White ambiance bulbs can't show red or orange, so they hold their warmest white through the first two phases, then follow the whites. White-only bulbs follow the brightness. On/off-only lights switch on at the end.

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

Requirements: Homebridge 1.8 or later (2.x works), Node.js 20, 22, 24 or 26, and a Hue bridge (the square v2 bridge or the Bridge Pro) that Homebridge can reach on TCP port 443.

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
      "endColorTemperatureK": 4500,
      "endBrightness": 100,
      "ifAlreadyOn": "skip"
    }
  ],
  "tickSeconds": 10
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `alarms[].startTime` | | 24-hour `HH:MM`, when the lights come on deep red |
| `alarms[].durationMinutes` | 30 | 1 to 180 |
| `alarms[].days` | | Any of `mon` … `sun`. With none, only the "… now" switch starts it |
| `alarms[].lights` | | Hue light ids (CLIP v2), chosen on the settings page |
| `alarms[].endColorTemperatureK` | 4500 | Final white, 2000 to 6500 K |
| `alarms[].endBrightness` | 100 | Final brightness, % |
| `alarms[].ifAlreadyOn` | `skip` | `skip` leaves a light that is already on alone; `takeover` fades it too |
| `tickSeconds` | 10 | How often each light gets its next point, 2 to 60 |
| `dryRun` | `false` | Log the light commands instead of sending them |
| `keyframes` | | A custom colour curve, see below |

### Custom colour curve

`keyframes` replaces the default deep red, salmon-orange and neutral white points. Each has a position (`at`, % of the duration, below 100), either a CIE 1931 colour (`x`, `y`) or a white (`kelvin`), and a `brightness` in %. The curve always ends at each alarm's final white and brightness; custom points are used as written, not scaled. Between two whites the bulbs fade in colour-temperature mode. The default curve is:

```json
"keyframes": [
  { "at": 0, "x": 0.616, "y": 0.371, "brightness": 1 },
  { "at": 25, "x": 0.616, "y": 0.371, "brightness": 25 },
  { "at": 50, "x": 0.531, "y": 0.337, "brightness": 51 },
  { "at": 75, "kelvin": 4239, "brightness": 75 }
]
```

The colours are the thread's RGB values converted to xy the way Home Assistant does it for Hue bulbs. Colours outside a bulb's gamut are moved to the nearest colour it can show.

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
