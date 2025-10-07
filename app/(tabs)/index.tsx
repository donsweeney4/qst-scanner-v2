import { useKeepAwake } from "expo-keep-awake";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { FlatList, Platform, SafeAreaView, StatusBar, StyleSheet, Text, View } from "react-native";
import { BleManager, ScanMode } from "react-native-ble-plx";
import { check, PERMISSIONS, request, RESULTS } from "react-native-permissions";

// ==== MATCHES THE ARDUINO PERIPHERAL CONSTANTS ====
const TARGET_NAME = "CSV_Streamer"; // MATCHES ARDUINO SKETCH (was 'qst')
const DATA_SERVICE_UUID = "00001234-0000-1000-8000-00805f9b34fb";
const DATA_CHAR_UUID    = "00005678-0000-1000-8000-00805f9b34fb";

// ---- Start/stop trigger after CCCD is enabled ----
const START_PAYLOAD_BYTES = new Uint8Array([0x01]);
const CCCD_SETTLE_MS = 200;

// Safety timeouts (ms)
const SCAN_WINDOW_MS = 12000;
const CONNECT_TIMEOUT_MS = 15000;
const LISTEN_TIMEOUT_MS = 25000; // Increased timeout for receiving 201 lines

export default function App() {
  useKeepAwake(); // keep screen on during testing

  const manager = useMemo(() => new BleManager(), []);
  const [status, setStatus] = useState("Idle");
  const [lastDevice, setLastDevice] = useState(null);
  const [advParams, setAdvParams] = useState(null);
  const [csvLines, setCsvLines] = useState([]); // State to hold the CSV lines
  const scanningRef = useRef(false);
  const stopScanTimer = useRef(null);
  const disconnectSub = useRef(null);
  const notifySub = useRef(null);
  const listenTimer = useRef(null);

  useEffect(() => {
    (async () => {
      await ensurePermissions();
      startScanCycle();
    })();

    return () => {
      clearTimers();
      try { manager.stopDeviceScan(); } catch {}
      try { disconnectSub.current && disconnectSub.current.remove(); } catch {}
      try { notifySub.current && notifySub.current.remove(); } catch {}
      manager.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const ensurePermissions = async () => {
    setStatus("Checking permissions…");

    if (Platform.OS === "android") {
      const toRequest = [];
      const scanPerm = PERMISSIONS.ANDROID.BLUETOOTH_SCAN;
      const connPerm = PERMISSIONS.ANDROID.BLUETOOTH_CONNECT;
      const fineLoc  = PERMISSIONS.ANDROID.ACCESS_FINE_LOCATION;

      const scanRes = await check(scanPerm).catch(() => RESULTS.DENIED);
      const connRes = await check(connPerm).catch(() => RESULTS.DENIED);
      const locRes  = await check(fineLoc).catch(() => RESULTS.DENIED);

      if (scanRes !== RESULTS.GRANTED) toRequest.push(scanPerm);
      if (connRes !== RESULTS.GRANTED) toRequest.push(connPerm);
      if (locRes !== RESULTS.GRANTED)  toRequest.push(fineLoc);
      for (const p of toRequest) { await request(p); }
    } else {
      // iOS: Permissions handled automatically
    }
  };

  const startScanCycle = () => {
    if (scanningRef.current) return;
    setCsvLines([]); // Clear old data
    setStatus("Scanning (high-speed)…");
    scanningRef.current = true;

    clearTimers();
    try { manager.stopDeviceScan(); } catch {}

    const scanOptions = {
      allowDuplicates: true,
      scanMode: ScanMode.LowLatency,
    };

    manager.startDeviceScan(
      null,
      scanOptions,
      async (error, device) => {
        if (error) {
          setStatus(`Scan error: ${error.message}`);
          restartScanSoon();
          return;
        }
        if (!device) return;

        const rssi = typeof device.rssi === "number" ? device.rssi : -999;
        const name = (device.name || device.localName || "").trim();
        const isConnectable = (device.isConnectable === undefined) ? true : !!device.isConnectable;

        if (!name) return;
        if (!isConnectable) return;
        // Check RSSI only if we are still far away, allow closer connection
        if (rssi < -90) return; 

        const nameOk = name.toLowerCase() === TARGET_NAME.toLowerCase();
        if (!nameOk) return;

        // Decode optional manufacturer data
        let decoded = null;
        try {
          const md = device.manufacturerData;
          if (md) decoded = decodeMfgData(md);
        } catch {}

        try { manager.stopDeviceScan(); } catch {}
        scanningRef.current = false;

        setLastDevice({ id: device.id, name, rssi });
        setAdvParams(decoded);
        setStatus(`Connecting to ${name} (${device.id})…`);
        await connectAndStream(device);
      }
    );

    stopScanTimer.current = setTimeout(() => {
      try { manager.stopDeviceScan(); } catch {}
      scanningRef.current = false;
      setStatus("No device found in window. Cycling…");
      restartScanSoon();
    }, SCAN_WINDOW_MS);
  };

  const connectAndStream = async (device) => {
    clearTimers();

    let connectedDevice = device;
    const connectTimeout = setTimeout(() => {
      setStatus("Connect timeout. Restarting scan…");
      safeDisconnect(connectedDevice);
      startScanCycle();
    }, CONNECT_TIMEOUT_MS);

    try {
      connectedDevice = await device.connect({ requestMTU: 185 }).catch(e => {
        throw new Error(`connect(): ${e?.message || e}`);
      });
      clearTimeout(connectTimeout);

      setStatus("Discovering services/characteristics…");
      connectedDevice = await connectedDevice.discoverAllServicesAndCharacteristics()
        .catch(e => { throw new Error(`discoverAll…(): ${e?.message || e}`); });

      if (Platform.OS === "android") {
        try { await connectedDevice.requestMTU(185); } catch {}
      }

      // 1) Enable notifications (writes CCCD)
      setStatus("Enabling notifications...");
      await enableNotifications(connectedDevice);

      // 2) Wait briefly so CCCD write settles
      await delay(CCCD_SETTLE_MS);

      // 3) Send start command
      setStatus("Sending START command (0x01)...");
      await sendStartCommand(connectedDevice);

      // 4) Start listening timer for data streaming completion
      setStatus("Streaming CSV data...");

      // The listen timer acts as a final safety net in case the disconnect fails
      listenTimer.current = setTimeout(async () => {
        setStatus("Stream timed out (or disconnected successfully). Restarting scan...");
        await safeDisconnect(connectedDevice);
        startScanCycle();
      }, LISTEN_TIMEOUT_MS);

      // 5) Setup disconnect handler
      disconnectSub.current = connectedDevice.onDisconnected((error, disconnectedDevice) => {
        clearTimers();
        setStatus(error ? `Disconnected with error: ${error.message}` : `Disconnected (Stream Complete).`);
        restartScanSoon(); // Restart scanning after a successful or unsuccessful stream
      });

    } catch (e) {
      clearTimeout(connectTimeout);
      setStatus(`Connect/setup failed: ${e?.message || e}`);
      await safeDisconnect(connectedDevice);
      restartScanSoon();
    }
  };

  const enableNotifications = async (connectedDevice) => {
    try { notifySub.current && notifySub.current.remove(); } catch {}
    notifySub.current = null;
    let receivedHeader = false;

    notifySub.current = connectedDevice.monitorCharacteristicForService(
      DATA_SERVICE_UUID,
      DATA_CHAR_UUID,
      (error, characteristic) => {
        if (error) {
          setStatus(`Notify stream error: ${error.message}`);
          safeDisconnect(connectedDevice);
          return;
        }
        if (!characteristic?.value) return;

        // --- NEW DATA PROCESSING LOGIC ---
        const csvLineString = base64ToAscii(characteristic.value);

        // Clear the safety timeout if we receive the first data point
        if (listenTimer.current) {
          clearTimeout(listenTimer.current);
          listenTimer.current = null;
        }

        // Only update the state if the line is not empty
        if (csvLineString.trim().length > 0) {
          setCsvLines(prevLines => {
            // Check if this is the first data line (after header)
            if (prevLines.length === 0 && !receivedHeader) {
                receivedHeader = true;
                return [{ id: String(prevLines.length), text: csvLineString }]; // Include header
            }
            // Append data line
            return [...prevLines, { id: String(prevLines.length), text: csvLineString }];
          });
          
          // Re-establish a new safety timeout for the rest of the stream
          listenTimer.current = setTimeout(async () => {
            setStatus("Stream paused or incomplete. Disconnecting and rescanning...");
            await safeDisconnect(connectedDevice);
            startScanCycle();
          }, LISTEN_TIMEOUT_MS);
        }
      }
    );
    // Write CCCD to enable notifications
    await connectedDevice.writeCharacteristicWithoutResponseForService(
        DATA_SERVICE_UUID,
        DATA_CHAR_UUID,
        btoa('01') // Write CCCD value (0x0001) as Base64. Note: react-native-ble-plx often handles the CCCD write automatically when using monitorCharacteristicForService, but writing '01' explicitly here ensures the peripheral knows we're ready.
    );
  };

  const sendStartCommand = async (connectedDevice) => {
    const payloadB64 = bytesToBase64(START_PAYLOAD_BYTES);

    try {
      // Use write-with-response first for reliability
      await connectedDevice.writeCharacteristicWithResponseForService(
        DATA_SERVICE_UUID,
        DATA_CHAR_UUID,
        payloadB64
      );
    } catch (eWith) {
      // Fallback to write-without-response
      try {
        await connectedDevice.writeCharacteristicWithoutResponseForService(
          DATA_SERVICE_UUID,
          DATA_CHAR_UUID,
          payloadB64
        );
      } catch (eWo) {
        throw new Error(`both writes failed: w/resp=${eWith?.message || eWith}; w/o=${eWo?.message || eWo}`);
      }
    }
  };

  const safeDisconnect = async (device) => {
    try { notifySub.current && notifySub.current.remove(); } catch {}
    notifySub.current = null;
    try { disconnectSub.current && disconnectSub.current.remove(); } catch {}
    disconnectSub.current = null;
    try { clearTimers(); } catch {}
    if (!device) return;
    try {
      const d = await manager.devices([device.id]);
      const actual = d?.[0] || device;
      if (actual && (await actual.isConnected())) {
        await actual.cancelConnection();
      }
    } catch {}
  };

  const clearTimers = () => {
    if (stopScanTimer.current) { clearTimeout(stopScanTimer.current); stopScanTimer.current = null; }
    if (listenTimer.current) { clearTimeout(listenTimer.current); listenTimer.current = null; }
  };

  const restartScanSoon = () => {
    clearTimers();
    setTimeout(() => startScanCycle(), 500);
  };

  return (
    <SafeAreaView style={styles.safe}>
      <StatusBar barStyle="dark-content" />
      <View style={styles.container}>
        <Text style={styles.title}>CSV BLE Data Streamer</Text>
        <Text style={styles.status}>{status}</Text>

        {lastDevice && (
          <View style={styles.card}>
            <Text style={styles.label}>Last match</Text>
            <Text>ID: {lastDevice.id}</Text>
            <Text>Name: {lastDevice.name}</Text>
            <Text>RSSI: {lastDevice.rssi} dBm</Text>
            {advParams && (
              <View style={{ marginTop: 6 }}>
                <Text style={styles.label}>Adv params (from mfg data)</Text>
                <Text>Interval min/max (ms): {advParams.minMs}/{advParams.maxMs}</Text>
                <Text>Sleep (s): {advParams.sleepS}</Text>
              </View>
            )}
          </View>
        )}

        <View style={styles.card}>
          <Text style={styles.label}>Received CSV Lines ({csvLines.length})</Text>
          {csvLines.length === 0 ? (
            <Text style={styles.mono}>[Awaiting stream start]</Text>
          ) : (
            <FlatList
              data={csvLines}
              keyExtractor={(item) => item.id}
              renderItem={({ item, index }) => (
                <Text style={styles.valueItem}>
                  {index}. {item.text}
                </Text>
              )}
              style={styles.csvList}
            />
          )}
        </View>

        <View style={styles.hintBox}>
          <Text style={styles.hint}>
            Flow: find 'CSV_Streamer' → connect → enable notifications → send 0x01 start command → receive 201 CSV lines → Arduino disconnects → rescan.
          </Text>
        </View>
      </View>
    </SafeAreaView>
  );
}

// --- Helpers ---
function decodeMfgData(b64) {
  // Decoding logic remains the same for Manufacturer Data
  const raw = atob(b64);
  const bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
  if (bytes.length < 6) return null;
  const companyId = bytes[0] | (bytes[1] << 8);
  const minMs = bytes[2];
  const maxMs = bytes[3];
  const win100 = bytes[4];
  const sleepS = bytes[5];
  return { companyId, minMs, maxMs, win100, sleepS };
}

function base64ToAscii(b64) {
    try {
        const raw = atob(b64);
        return raw;
    } catch {
        return "";
    }
}

function delay(ms) {
  return new Promise(res => setTimeout(res, ms));
}

function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

// Removed the unused parseIntsFromBase64 helper

function atob(input) {
  if (typeof global?.atob === "function") return global.atob(input);
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=";
  let str = input.replace(/=+$/, "");
  let output = "";
  if (str.length % 4 === 1) return "";
  for (let bc = 0, bs = 0, buffer, i = 0; (buffer = str.charAt(i++)); ) {
    const idx = chars.indexOf(buffer);
    if (idx === -1) continue;
    bs = bc % 4 ? bs * 64 + idx : idx;
    if (bc++ % 4) output += String.fromCharCode(255 & (bs >> ((-2 * bc) & 6)));
  }
  return output;
}

function btoa(input = "") {
  if (typeof global?.btoa === "function") return global.btoa(input);
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=";
  let str = input;
  let output = "";
  for (let block = 0, charCode, i = 0, map = chars;
       str.charAt(i | 0) || ((map = "="), i % 1);
       output += map.charAt(63 & (block >> (8 - (i % 1) * 8)))) {
    charCode = str.charCodeAt((i += 3 / 4));
    if (charCode > 0xff) {
      throw new Error("'btoa' failed: The string to be encoded contains characters outside of the Latin1 range.");
    }
    block = (block << 8) | charCode;
  }
  return output;
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: "#fff" },
  container: { flex: 1, padding: 16, gap: 14 },
  title: { fontSize: 24, fontWeight: "700" },
  status: { fontSize: 16 },
  card: { padding: 12, borderWidth: 1, borderColor: "#ddd", borderRadius: 12, gap: 6 },
  label: { fontWeight: "700" },
  mono: { fontFamily: Platform.select({ ios: "Menlo", android: "monospace" }) },
  csvList: { maxHeight: 300 }, // Constrain FlatList height for visibility
  valueItem: {
    fontSize: 14,
    fontFamily: Platform.select({ ios: "Menlo", android: "monospace" }),
    paddingVertical: 2,
    color: '#333'
  },
  hintBox: { padding: 10, backgroundColor: "#f7f7f7", borderRadius: 12 },
  hint: { fontSize: 12, color: '#666' }
});
