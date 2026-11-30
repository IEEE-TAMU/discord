/*
 * IEEE TAMU Lounge Officer Presence Sensor
 *
 * ESP32 wired to ieee-tamu-5B over USB. It reads the LM393 light sensor and
 * prints presence lines on the serial port; a small bridge service on the host
 * forwards them to the Discord bot. The ESP32 does not use Wi-Fi or HTTP.
 *
 * Wiring (LM393 photoresistor module):
 *   - VCC -> 3V3  (do not use 5V: DO would be 5V on the ESP32 pin)
 *   - GND -> GND
 *   - DO  -> GPIO 21
 *   - Optional red LED:   GPIO 22 -> 220-330 ohm resistor -> LED -> GND
 *   - Optional green LED: GPIO 23 -> 220-330 ohm resistor -> LED -> GND
 *
 * Adjust the module's potentiometer so its DO LED turns on when the room light
 * is on. Most LM393 modules output LOW for "light detected"; if yours is
 * inverted, set LIGHT_ACTIVE_LOW to false.
 *
 * Serial protocol, 115200 8N1:
 *   PRESENCE:PRESENT
 *   PRESENCE:EMPTY
 * Printed once at boot, on every stable change, and every 15 seconds as a
 * heartbeat. The host bridge ignores any other line (including boot noise).
 */

#include <Arduino.h>

// ---------------------------------------------------------------------------
// Pins
// ---------------------------------------------------------------------------
constexpr uint8_t LIGHT_SENSOR_PIN = 21;
constexpr uint8_t RED_LED_PIN = 22;
constexpr uint8_t GREEN_LED_PIN = 23;

// Most LM393 light modules pull DO LOW when light is detected.
constexpr bool LIGHT_ACTIVE_LOW = true;

// ---------------------------------------------------------------------------
// Timing
// ---------------------------------------------------------------------------
constexpr uint32_t LIGHT_STABLE_MS = 1000;
constexpr uint32_t HEARTBEAT_MS = 15000;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
bool officerPresent = false;
bool lastRawLight = false;
uint32_t lastLightChangeMs = 0;
uint32_t lastHeartbeatMs = 0;

bool readLightOn() {
  const bool raw = digitalRead(LIGHT_SENSOR_PIN);
  return LIGHT_ACTIVE_LOW ? raw == LOW : raw == HIGH;
}

void applyLedState() {
  digitalWrite(RED_LED_PIN, officerPresent ? LOW : HIGH);
  digitalWrite(GREEN_LED_PIN, officerPresent ? HIGH : LOW);
}

void printPresence() {
  Serial.println(officerPresent ? F("PRESENCE:PRESENT") : F("PRESENCE:EMPTY"));
}

void pollLight(uint32_t now) {
  const bool reading = readLightOn();

  // Require the new light state to hold before accepting it so flicker and
  // shadows do not spam the bridge with presence changes.
  if (reading != lastRawLight) {
    lastRawLight = reading;
    lastLightChangeMs = now;
  }

  if (now - lastLightChangeMs < LIGHT_STABLE_MS || reading == officerPresent) {
    return;
  }

  officerPresent = reading;
  applyLedState();
  printPresence();
  lastHeartbeatMs = now;

  Serial.printf("[LIGHT] %s\n", officerPresent ? "ON - officer present" : "OFF - lounge empty");
}

void setup() {
  Serial.begin(115200);
  delay(200);

  pinMode(LIGHT_SENSOR_PIN, INPUT);
  pinMode(RED_LED_PIN, OUTPUT);
  pinMode(GREEN_LED_PIN, OUTPUT);

  officerPresent = readLightOn();
  lastRawLight = officerPresent;
  lastLightChangeMs = millis();
  applyLedState();

  printPresence();
  lastHeartbeatMs = millis();

  Serial.printf("[BOOT] lounge light sensor ready, state: %s\n", officerPresent ? "PRESENT" : "EMPTY");
}

void loop() {
  const uint32_t now = millis();

  pollLight(now);

  if (now - lastHeartbeatMs >= HEARTBEAT_MS) {
    lastHeartbeatMs = now;
    printPresence();
  }
}
