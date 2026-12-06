/**
 * ESP32 Firmware: USB Serial Mode (Physical Sensor Pad, CD4067 MUX)
 * Target board: ESP32 Dev Module.  Baud: 115200.
 *
 * Commands from the backend (newline terminated):  START | STOP
 */
/**
 * Wiring (CD4067 16-channel analog MUX reads the 8 columns, ESP32 drives the 8 rows)
 *
 *   Rows   : ESP32 GPIO 13, 14, 33, 16, 17, 19, 2, 4  -> sensor pad row lines
 *   MUX    : CD4067 SIG  -> GPIO 32 (ADC1_CH4)
 *            S0, S1, S2  -> GPIO 27, 26, 25
 *            S3          -> GND (only channels C0..C7 are used for the 8 columns)
 *            C0..C7      -> sensor pad column lines
 *            EN          -> GND, VCC -> 3V3, GND -> GND
 *   Each column line has a 20 kOhm pull-down resistor to GND.
 *
 * Output : 64 values per frame, 0.000 - 3.300 V, comma separated, 10 Hz,
 *          sent only after the backend sends "START" and until it sends "STOP".
 */

#define ROWS 8
#define COLS 8
#define SENSORS_COUNT 64

// ---- Hardware pin map (physical CD4067 MUX wiring) ----
const int rowPins[ROWS]    = {13, 14, 33, 16, 17, 19, 2, 4};
const int MUX_SIG          = 32;            // ADC1_CH4 (safe to use with Wi-Fi / BLE)
const int muxSelectPins[3] = {27, 26, 25};  // S0, S1, S2 (S3 tied to GND)

const float ADC_MAX_COUNTS = 4095.0;
const float ADC_REF_VOLTS  = 3.3;
const unsigned long TX_INTERVAL_MS = 100;   // 10 Hz

bool monitoring = false;
unsigned long lastTxTime = 0;

void initSensorPins() {
  analogReadResolution(12);
  analogSetPinAttenuation(MUX_SIG, ADC_11db);
  pinMode(MUX_SIG, INPUT);
  for (int i = 0; i < 3; i++) {
    pinMode(muxSelectPins[i], OUTPUT);
    digitalWrite(muxSelectPins[i], LOW);
  }
  for (int r = 0; r < ROWS; r++) {
    pinMode(rowPins[r], INPUT);   // high impedance until the row is scanned
  }
}

inline void selectMuxChannel(int channel) {
  digitalWrite(muxSelectPins[0], channel & 0x01);
  digitalWrite(muxSelectPins[1], (channel >> 1) & 0x01);
  digitalWrite(muxSelectPins[2], (channel >> 2) & 0x01);
}

// Fills out[64] (row-major) with voltages 0.000 - 3.300 V.
void scanMatrix(float *out) {
  for (int r = 0; r < ROWS; r++) {
    pinMode(rowPins[r], OUTPUT);
    digitalWrite(rowPins[r], HIGH);
    for (int c = 0; c < COLS; c++) {
      selectMuxChannel(c);
      delayMicroseconds(50);                       // let MUX + signal settle
      int raw = analogRead(MUX_SIG);
      float v = (raw / ADC_MAX_COUNTS) * ADC_REF_VOLTS;
      if (v < 0.0) v = 0.0;
      if (v > ADC_REF_VOLTS) v = ADC_REF_VOLTS;
      out[r * COLS + c] = v;
    }
    digitalWrite(rowPins[r], LOW);
    pinMode(rowPins[r], INPUT);
  }
}

// Builds "v1,v2,...,v64" with 3 decimals.
String buildCsv(const float *values) {
  String csv;
  csv.reserve(SENSORS_COUNT * 7);
  for (int i = 0; i < SENSORS_COUNT; i++) {
    csv += String(values[i], 3);
    if (i < SENSORS_COUNT - 1) csv += ",";
  }
  return csv;
}

void setup() {
  Serial.begin(115200);
  initSensorPins();
  Serial.println("ESP32 Sensor Matrix Scanner (USB Serial) initialized.");
}

void loop() {
  if (Serial.available()) {
    String command = Serial.readStringUntil('\n');
    command.trim();
    if (command == "START") {
      monitoring = true;
      Serial.println("MONITORING_STARTED");
    } else if (command == "STOP") {
      monitoring = false;
      Serial.println("MONITORING_STOPPED");
    }
  }

  if (!monitoring) return;

  unsigned long now = millis();
  if (now - lastTxTime >= TX_INTERVAL_MS) {
    lastTxTime = now;
    float values[SENSORS_COUNT];
    scanMatrix(values);
    Serial.println(buildCsv(values));
  }
}
