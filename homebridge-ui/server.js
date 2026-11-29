/* global process, setTimeout, clearTimeout, console */
import { HomebridgePluginUiServer } from '@homebridge/plugin-ui-utils';
import Bonjour from 'bonjour-service';
import { exec } from 'child_process';
import { promisify } from 'util';
import { existsSync, writeFileSync, createWriteStream, rmSync, mkdirSync, chmodSync } from 'fs';
import androidtvRemote from 'androidtv-remote';
import path from 'path';
import https from 'https';
import { fileURLToPath } from 'url';

const execAsync = promisify(exec);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function findAdbEndpointsViaCli(adb, targetIp) {
  const result = { pairingEndpoint: null, connectEndpoint: null };
  if (!adb || !targetIp) {
    return result;
  }
  try {
    const { stdout } = await execAsync(`"${adb}" mdns services`, { timeout: 4000 });
    const lines = stdout.split('\n');
    for (const line of lines) {
      if (line.includes(targetIp)) {
        const parts = line.trim().split(/\s+/);
        const ep = parts.find((p) => p.startsWith(targetIp + ':'));
        if (ep) {
          if (line.includes('pairing') || line.includes('_adb-tls-pairing')) {
            result.pairingEndpoint = ep;
          } else if (line.includes('connect') || line.includes('_adb-tls-connect')) {
            result.connectEndpoint = ep;
          }
        }
      }
    }
  } catch { /* ignore */ }
  return result;
}

async function isAdbWorking(cmd) {
  if (!cmd) {
    return false;
  }
  try {
    const { stdout } = await execAsync(`"${cmd}" version`, { timeout: 3000 });
    // Guard against Bionic libc fdsan crash on Linux (AOSP v35/v36 static builds crash on daemon startup)
    if (process.platform === 'linux' && (stdout.includes('36.0.0') || stdout.includes('35.0.2'))) {
      try {
        await execAsync(`"${cmd}" start-server`, { timeout: 4000 });
      } catch {
        return false;
      }
    }
    return true;
  } catch {
    try {
      await execAsync(`"${cmd}" --version`, { timeout: 3000 });
      return true;
    } catch {
      return false;
    }
  }
}

async function tryAutoInstallAdb() {
  if (process.platform !== 'linux') {
    return;
  }

  // 1. Entware / opkg (Synology DSM native, QNAP, OpenWrt)
  if (existsSync('/opt/bin/opkg') || existsSync('/bin/opkg')) {
    try {
      console.log('[ADBCast UI] Entware/opkg detected. Installing adb via opkg...');
      const opkg = existsSync('/opt/bin/opkg') ? '/opt/bin/opkg' : 'opkg';
      await execAsync(`${opkg} update && ${opkg} install adb`, { timeout: 60000 });
      if ((await isAdbWorking('/opt/bin/adb')) || (await isAdbWorking('adb'))) {
        return;
      }
    } catch (e) {
      console.error('[ADBCast UI] opkg auto-install failed:', e.message);
    }
  }

  // 2. Alpine Linux (Docker container on Synology DSM)
  if (existsSync('/etc/alpine-release')) {
    try {
      console.log('[ADBCast UI] Attempting to auto-install android-tools via apk...');
      try {
        await execAsync('sudo -n apk add --no-cache android-tools', { timeout: 30000 });
      } catch {
        await execAsync('apk add --no-cache android-tools', { timeout: 30000 });
      }
      if ((await isAdbWorking('adb')) || (await isAdbWorking('/usr/bin/adb'))) {
        return;
      }
    } catch (e) {
      console.error('[ADBCast UI] apk auto-install failed:', e.message);
    }
  }

  // 3. Debian / Ubuntu
  if (existsSync('/etc/debian_version')) {
    try {
      console.log('[ADBCast UI] Attempting to auto-install adb via apt-get...');
      try {
        await execAsync(
          'sudo -n apt-get update -qq && (sudo -n apt-get install -y -qq adb || sudo -n apt-get install -y -qq android-tools-adb)',
          { timeout: 60000 },
        );
      } catch {
        await execAsync(
          'apt-get update -qq && (apt-get install -y -qq adb || apt-get install -y -qq android-tools-adb)',
          { timeout: 60000 },
        );
      }
      if ((await isAdbWorking('adb')) || (await isAdbWorking('/usr/bin/adb'))) {
        return;
      }
    } catch (e) {
      console.error('[ADBCast UI] apt-get auto-install failed:', e.message);
    }
  }

  // 4. Arch Linux
  if (existsSync('/etc/arch-release')) {
    try {
      console.log('[ADBCast UI] Arch Linux detected. Installing android-tools via pacman...');
      try {
        await execAsync('sudo -n pacman -S --noconfirm android-tools', { timeout: 60000 });
      } catch {
        await execAsync('pacman -S --noconfirm android-tools', { timeout: 60000 });
      }
    } catch (e) {
      console.error('[ADBCast UI] pacman auto-install failed:', e.message);
    }
  }

  // 5. Automatic binary download (Linux ARM/ARM64 34.0.3 without fdsan bug, or x86_64)
  try {
    const binDir = path.join(__dirname, '..', 'bin');
    const platformToolsDir = path.join(binDir, 'platform-tools');
    if (existsSync(platformToolsDir)) {
      rmSync(platformToolsDir, { recursive: true, force: true });
    }
    mkdirSync(binDir, { recursive: true });

    let downloadUrl = 'https://dl.google.com/android/repository/platform-tools-latest-linux.zip';
    if (process.arch === 'arm') {
      downloadUrl = 'https://github.com/lzhiyong/android-sdk-tools/releases/download/34.0.3/android-sdk-tools-static-arm.zip';
    } else if (process.arch === 'arm64') {
      downloadUrl = 'https://github.com/lzhiyong/android-sdk-tools/releases/download/34.0.3/android-sdk-tools-static-aarch64.zip';
    } else if (process.arch === 'ia32') {
      downloadUrl = 'https://github.com/lzhiyong/android-sdk-tools/releases/download/34.0.3/android-sdk-tools-static-i686.zip';
    }

    const zipPath = path.join(binDir, 'platform-tools.zip');
    console.log(`[ADBCast UI] Downloading stable ADB binary from ${downloadUrl}...`);
    
    // Download helper
    await new Promise((resolve, reject) => {
      const file = createWriteStream(zipPath);
      const getReq = (targetUrl) => {
        https.get(targetUrl, (res) => {
          if (res.statusCode === 301 || res.statusCode === 302) {
            getReq(res.headers.location);
            return;
          }
          if (res.statusCode !== 200) {
            reject(new Error(`HTTP ${res.statusCode}`));
            return;
          }
          res.pipe(file);
          file.on('finish', () => file.close(resolve));
        }).on('error', (err) => {
          if (existsSync(zipPath)) {
            rmSync(zipPath, { force: true });
          }
          reject(err);
        });
      };
      getReq(downloadUrl);
    });

    // Extract helper
    try {
      await execAsync(`unzip -o "${zipPath}" -d "${binDir}"`);
    } catch {
      try {
        await execAsync(`7z x -y "${zipPath}" -o"${binDir}"`);
      } catch {
        try {
          await execAsync(`python3 -m zipfile -e "${zipPath}" "${binDir}"`);
        } catch {
          await execAsync(`python -m zipfile -e "${zipPath}" "${binDir}"`);
        }
      }
    }

    const adbBinary = path.join(platformToolsDir, 'adb');
    if (existsSync(adbBinary)) {
      try {
        chmodSync(adbBinary, 0o755); 
      } catch { /* ignore */ }
    }
    if (existsSync(zipPath)) {
      rmSync(zipPath, { force: true });
    }
  } catch (err) {
    console.error('[ADBCast UI] Binary auto-download failed:', err.message);
  }
}

let autoInstallAttempted = false;

async function getAdbPath(customCandidate) {
  const localAdb = path.join(__dirname, '..', 'bin', 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
  const paths = [
    customCandidate,
    '/opt/bin/adb',
    '/opt/sbin/adb',
    '/usr/syno/bin/adb',
    '/var/packages/android-tools/target/bin/adb',
    '/usr/local/bin/adb',
    '/usr/bin/adb',
    '/bin/adb',
    '/opt/homebrew/bin/adb',
    localAdb,
    'adb',
  ].filter(Boolean);

  for (const p of paths) {
    if (await isAdbWorking(p)) {
      return p;
    }
  }

  if (!autoInstallAttempted) {
    autoInstallAttempted = true;
    await tryAutoInstallAdb();

    for (const p of paths) {
      if (await isAdbWorking(p)) {
        return p;
      }
    }
  }

  return null;
}

class PluginUiServer extends HomebridgePluginUiServer {
  constructor() {
    super();
    this.bonjour = new Bonjour.Bonjour();
    
    // Debug endpoint
    this.onRequest('/debug', this.debugWrite.bind(this));

    // Check ADB status
    this.onRequest('/check-adb', this.checkAdb.bind(this));
    this.onRequest('/verify-adb-path', this.verifyAdbPath.bind(this));
    // API endpoint for discovering devices
    this.onRequest('/discover', this.discoverDevices.bind(this));
    
    // API endpoint for pairing ADB
    this.onRequest('/pair-adb', this.pairAdb.bind(this));
    
    // API endpoint for deleting/disconnecting ADB
    this.onRequest('/delete-device', this.deleteDevice.bind(this));
    
    // API endpoint for pairing Android TV Remote
    this.onRequest('/start-remote-pairing', this.startRemotePairing.bind(this));
    this.onRequest('/submit-remote-pin', this.submitRemotePin.bind(this));
    
    // API endpoint for restarting Homebridge
    this.onRequest('/restart-homebridge', this.restartHomebridge.bind(this));

    this.ready();
  }
  
  async deleteDevice(payload) {
    const { ip, adbIpPort } = payload;
    try {
      const adb = await getAdbPath();
      if (adb) {
        if (ip) {
          try {
            await execAsync(`"${adb}" disconnect ${ip}`); 
          } catch { /* ignore */ }
        }
        if (adbIpPort) {
          try {
            await execAsync(`"${adb}" disconnect ${adbIpPort}`); 
          } catch { /* ignore */ }
        }
      }
      return { success: true };
    } catch (e) {
      return { success: false, message: e.message };
    }
  }
  
  async debugWrite(payload) {
    writeFileSync('/tmp/hb_ui_debug.json', JSON.stringify(payload, null, 2));
    return { ok: true };
  }

  async verifyAdbPath(payload) {
    const candidate = payload && payload.adbPath ? payload.adbPath.trim() : null;
    const resolved = await getAdbPath(candidate);
    if (resolved) {
      let version = 'unknown';
      try {
        const { stdout } = await execAsync(`"${resolved}" version`, { timeout: 3000 });
        const firstLine = stdout.split('\n')[0];
        if (firstLine) {
          version = firstLine.trim();
        }
      } catch { /* ignore */ }
      return { success: true, adbPath: resolved, version };
    }
    return {
      success: false,
      error: 'ADB binary not found or not executable. Please verify the path or install android-tools.',
    };
  }

  async checkAdb() {
    try {
      const adb = await getAdbPath();
      if (!adb) {
        return { connected: false, error: 'ADB is not installed on this host.' };
      }
      const { stdout } = await execAsync(`"${adb}" devices -l`, { timeout: 3000 });
      const lines = stdout.split('\n').filter(l => l.includes('device ') && !l.startsWith('List'));
      if (lines.length > 0) {
        // Try to get the TV's IP address via adb shell
        let ip = null;
        try {
          const { stdout: ipOut } = await execAsync(`"${adb}" shell ip route | grep src | awk '{print $9}'`, { timeout: 3000 });
          ip = ipOut.trim();
        } catch { /* ignore */ }
        
        // Try to get the adb connect port from the device identifier
        const match = lines[0].match(/^(\S+)\s+device/);
        const deviceId = match ? match[1] : null;
        
        // If it's an IP:port format, use it directly
        let endpoint = null;
        if (deviceId && deviceId.match(/^\d+\.\d+\.\d+\.\d+:\d+$/)) {
          endpoint = deviceId;
        } else if (ip) {
          endpoint = ip + ':5555';
        }
        
        return { connected: true, endpoint: endpoint, ip: ip, deviceId: deviceId };
      }
      return { connected: false };
    } catch (e) {
      return { connected: false, error: e.message };
    }
  }
  
  async discoverDevices() {
    return new Promise((resolve) => {
      const devices = {};
      
      const addDevice = (s, type) => {
        if (!s || !s.addresses || s.addresses.length === 0) {
          return;
        }
        // Prioritize IPv4 address to prevent separate IPv4/IPv6 cards for the same TV
        const ip = s.addresses.find(addr => addr.includes('.')) || s.addresses[0];
        if (!ip) {
          return;
        }

        if (!devices[ip]) {
          devices[ip] = { ip, id: null, cast: false, remote: false, adbPairing: false, adbConnect: false };
        }
        
        let friendlyName = null;
        if (s.txt && s.txt.fn) {
          friendlyName = typeof s.txt.fn === 'string' ? s.txt.fn : s.txt.fn.toString();
        } else if (s.name) {
          // Strip the 32-character hex suffix from name if it matches Cast suffix pattern
          friendlyName = s.name.replace(/-[a-fA-F0-9]{32}$/, '').replace(/_/g, ' ');
        }

        // Set or refine the friendly name
        if (friendlyName && (!devices[ip].name || devices[ip].name.match(/[a-fA-F0-9]{32}/))) {
          devices[ip].name = friendlyName;
        }

        if (s.txt && s.txt.id) {
          devices[ip].id = s.txt.id;
        }

        if (type === 'cast') {
          devices[ip].cast = true;
        }
        if (type === 'remote') {
          devices[ip].remote = true;
        }
        if (type === 'adb-pairing') {
          devices[ip].adbPairing = true;
          devices[ip].adbPairingEndpoint = `${ip}:${s.port}`;
        }
        if (type === 'adb-connect') {
          devices[ip].adbConnect = true;
          devices[ip].adbConnectEndpoint = `${ip}:${s.port}`;
        }
      };

      const browserCast = this.bonjour.find({ type: 'googlecast' }, (s) => addDevice(s, 'cast'));
      const browserRemote = this.bonjour.find({ type: 'androidtvremote2' }, (s) => addDevice(s, 'remote'));
      const browserAdbP = this.bonjour.find({ type: 'adb-tls-pairing' }, (s) => addDevice(s, 'adb-pairing'));
      const browserAdbC = this.bonjour.find({ type: 'adb-tls-connect' }, (s) => addDevice(s, 'adb-connect'));
      
      setTimeout(() => {
        browserCast.stop();
        browserRemote.stop();
        browserAdbP.stop();
        browserAdbC.stop();
        resolve(Object.values(devices));
      }, 5000);
    });
  }
  
  async pairAdb(payload) {
    const { ip, endpoint, pairingEndpoint, connectEndpoint, code, adbPath: customPath } = payload;
    let pairTarget = pairingEndpoint || endpoint;
    let connectTarget = connectEndpoint || pairingEndpoint || endpoint;

    try {
      const configAdb = (this.pluginConfig && this.pluginConfig[0] && this.pluginConfig[0].adbPath) || null;
      let adb = await getAdbPath(customPath || configAdb);
      if (!adb) {
        return { 
          success: false, 
          requireAdbPath: true,
          message: 'ADB is not installed or detected on this system or container. You can specify a custom path (e.g. /opt/bin/adb) or install android-tools.', 
        };
      }

      // If pairing target is not provided, perform instant CLI mDNS discovery
      if (!pairTarget && ip) {
        const cliEndpoints = await findAdbEndpointsViaCli(adb, ip);
        if (cliEndpoints.pairingEndpoint) {
          pairTarget = cliEndpoints.pairingEndpoint;
        }
        if (cliEndpoints.connectEndpoint) {
          connectTarget = cliEndpoints.connectEndpoint;
        }
      }

      if (!pairTarget) {
        return {
          success: false,
          requireManualPort: true,
          message: 'Could not auto-detect pairing port over Wi-Fi. Please enter the Pairing Port shown in the TV popup.',
        };
      }

      // 1. Perform TLS PIN Pairing
      let pairOut = '';
      let pairErr = '';
      try {
        const res = await execAsync(`"${adb}" pair ${pairTarget} ${code}`, { timeout: 12000 });
        pairOut = res.stdout;
        pairErr = res.stderr;
      } catch (pairEx) {
        pairErr = pairEx.message || String(pairEx);
        // Self-heal fdsan crash on Linux by reinstalling 34.0.3 and retrying
        if (pairErr.includes('fdsan') || pairErr.includes('cannot connect to daemon')) {
          console.log('[ADBCast UI] Detected fdsan crash during pairing. Auto-installing stable ADB 34.0.3...');
          autoInstallAttempted = false;
          await tryAutoInstallAdb();
          const stableAdb = await getAdbPath(customPath || configAdb);
          if (stableAdb) {
            try {
              const retryRes = await execAsync(`"${stableAdb}" pair ${pairTarget} ${code}`, { timeout: 12000 });
              pairOut = retryRes.stdout;
              pairErr = retryRes.stderr;
              adb = stableAdb;
            } catch (retryEx) {
              pairErr = retryEx.message || String(retryEx);
            }
          }
        }
      }

      if (!pairOut.includes('Successfully paired')) {
        return { success: false, message: pairOut || pairErr || 'ADB Pairing rejected. Check PIN.' };
      }

      // 2. Connect to the TV's wireless connect port
      let activeEndpoint = connectTarget || pairTarget;
      if (connectTarget) {
        try {
          await execAsync(`"${adb}" connect ${connectTarget}`, { timeout: 8000 });
        } catch { /* ignore */ }
      }

      // 3. Attempt to unlock permanent port 5555 via tcpip
      const targetHost = ip || (pairTarget ? pairTarget.split(':')[0] : null);
      if (targetHost) {
        try {
          const targetId = connectTarget || pairTarget;
          await execAsync(`"${adb}" -s ${targetId} tcpip 5555`, { timeout: 4000 });
          await new Promise((r) => setTimeout(r, 1000));
          const { stdout: c5555 } = await execAsync(`"${adb}" connect ${targetHost}:5555`, { timeout: 6000 });
          if (c5555.includes('connected to') || c5555.includes('already connected')) {
            activeEndpoint = `${targetHost}:5555`;
          }
        } catch {
          // If tcpip 5555 is not permitted by OEM, keep connectTarget
        }
      }

      return {
        success: true,
        message: 'Successfully paired and connected ADB!',
        activeEndpoint: activeEndpoint || connectTarget,
      };
    } catch (e) {
      return { success: false, message: e.message };
    }
  }

  async startRemotePairing(payload) {
    const { ip } = payload;
    if (this.currentRemote) {
      try {
        this.currentRemote.stop();
      } catch { /* ignore */ }
      this.currentRemote = null;
      await new Promise((r) => setTimeout(r, 400));
    }
    return new Promise((resolve) => {
      let resolved = false;
      const timeout = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          if (this.currentRemote) {
            try {
              this.currentRemote.stop();
            } catch {
              /* ignore */
            }
            this.currentRemote = null;
          }
          resolve({
            success: false,
            message: 'Pairing request timed out. Ensure the TV is on, on the same Wi-Fi network, and not in deep sleep.',
          });
        }
      }, 10000);

      try {
        const remote = new androidtvRemote.AndroidRemote(ip, {
          pairing_port: 6467,
          remote_port: 6466,
          name: 'homebridge-google-tv',
          cert: {},
        });

        this.currentRemote = remote;

        remote.on('secret', () => {
          if (!resolved) {
            resolved = true;
            clearTimeout(timeout);
            resolve({ success: true });
          }
        });

        remote.on('error', (err) => {
          if (!resolved) {
            resolved = true;
            clearTimeout(timeout);
            this.currentRemote = null;
            resolve({ success: false, message: err?.message || err?.toString() || 'Pairing error' });
          }
        });

        remote.start().catch((err) => {
          if (!resolved) {
            resolved = true;
            clearTimeout(timeout);
            this.currentRemote = null;
            resolve({ success: false, message: err?.message || err?.toString() || 'Failed to connect to TV port 6467' });
          }
        });
      } catch (e) {
        if (!resolved) {
          resolved = true;
          clearTimeout(timeout);
          this.currentRemote = null;
          resolve({ success: false, message: e.message });
        }
      }
    });
  }

  async submitRemotePin(payload) {
    const { code } = payload;
    return new Promise((resolve) => {
      if (!this.currentRemote) {
        return resolve({ success: false, message: 'Session expired. Start pairing again.' });
      }

      const timeout = setTimeout(() => {
        if (this.currentRemote) {
          this.currentRemote.stop();
          this.currentRemote = null;
        }
        resolve({ success: false, message: 'Pairing request timed out. Please try again.' });
      }, 15000);

      this.currentRemote.removeAllListeners('ready');
      this.currentRemote.removeAllListeners('error');

      this.currentRemote.on('ready', () => {
        clearTimeout(timeout);
        const cert = this.currentRemote.getCertificate();
        this.currentRemote.stop();
        this.currentRemote = null;
        resolve({ success: true, cert });
      });

      this.currentRemote.on('error', (err) => {
        clearTimeout(timeout);
        if (this.currentRemote) {
          this.currentRemote.stop();
          this.currentRemote = null;
        }
        resolve({ success: false, message: err.toString() });
      });

      try {
        const sent = this.currentRemote.sendCode(code);
        if (!sent) {
          clearTimeout(timeout);
          if (this.currentRemote) {
            this.currentRemote.stop();
            this.currentRemote = null;
          }
          resolve({ success: false, message: 'Incorrect PIN code entered.' });
        }
      } catch (e) {
        clearTimeout(timeout);
        if (this.currentRemote) {
          this.currentRemote.stop();
          this.currentRemote = null;
        }
        resolve({ success: false, message: e.message });
      }
    });
  }

  async restartHomebridge() {
    setTimeout(() => {
      exec('pkill -9 -f homebridge', (err) => {
        if (err) {
          console.error('[ADBCast UI] Failed to restart Homebridge via pkill:', err);
          process.exit(0);
        }
      });
    }, 1000);
    return { success: true };
  }
}

(() => {
  return new PluginUiServer();
})();



