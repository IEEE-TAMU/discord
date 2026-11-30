# Lounge officer presence sensor

ESP32 firmware for the lounge light sensor. The ESP32 is connected by USB to
`ieee-tamu-5B` and only writes to its serial port. A small systemd service on
that host reads the serial lines and posts the presence state to the Discord
bot. The ESP32 has no Wi-Fi or HTTP code.

## Hardware

| Part                         | Connection                                    |
| ---------------------------- | --------------------------------------------- |
| Photoresistor module (LM393) | VCC -> 3V3, GND -> GND, DO -> GPIO 21         |
| Red LED (optional)           | GPIO 22 -> 220-330 ohm resistor -> LED -> GND |
| Green LED (optional)         | GPIO 23 -> 220-330 ohm resistor -> LED -> GND |

Power the module from **3.3 V**, not 5 V, so its DO output stays within the
ESP32's voltage range. Adjust the module's potentiometer until its DO indicator
LED turns on when the room light is on and turns off when the room is dark.

Most LM393 light modules output **LOW** when light is detected. If yours does the
opposite, change `LIGHT_ACTIVE_LOW` to `false` near the top of the sketch.

## Serial protocol

The ESP32 prints one of these lines at **115200 8N1**:

```text
PRESENCE:PRESENT
PRESENCE:EMPTY
```

It prints the current state once at boot, on every stable change, and every 15
seconds as a heartbeat. The host bridge ignores any other line, including the
ESP32 boot noise. If the USB cable is unplugged or the ESP32 dies, heartbeats
stop and the bot marks the sensor offline after 90 seconds.

## Host bridge

The bridge runs on `ieee-tamu-5B` as the `lounge-presence` systemd service. It
reads `/dev/lounge-presence`, which is a udev symlink for the CP2102 adapter, and
posts to `http://192.168.1.10/officer-status` with the bearer key from SOPS.

The service and udev rule live in the `nix-cluster` repository under
`modules/lounge-presence.nix`.

## Flash and test

The ESP32 is normally plugged into `ieee-tamu-5B`. For flashing, move the USB
cable to your workstation (or stop the host bridge first if flashing from the
host) and run:

```sh
arduino-cli compile --fqbn esp32:esp32:esp32 .
arduino-cli upload --fqbn esp32:esp32:esp32 -p /dev/ttyUSB0 .
arduino-cli monitor -p /dev/ttyUSB0 -c baudrate=115200
```

Or open the folder in the Arduino IDE and upload normally. The serial monitor
should show:

```text
PRESENCE:PRESENT
[BOOT] lounge light sensor ready, state: PRESENT
```

Cover or uncover the sensor; within about a second you should see the state
change, followed by the heartbeat every 15 seconds.

Once flashed, plug the ESP32 back into the same USB port on `ieee-tamu-5B`. The
udev rule recreates `/dev/lounge-presence` and the bridge reconnects
automatically.

## Behaviour

- Requires one second of stable light state before reporting a change.
- Reports immediately on change, then heartbeats every 15 seconds.
- No Wi-Fi, HTTP, API key, or network configuration on the ESP32.
- Optional LEDs show green for present, red for empty.
