/* eslint-disable @typescript-eslint/no-explicit-any */
import { EventEmitter } from 'events';
import { exec } from 'child_process';
import { promisify } from 'util';
import { existsSync } from 'fs';
import { getLocalAdbPath, installAdb, isAdbExecutable } from './ADBInstaller.js';

const execAsync = promisify(exec);

// Resolve ADB path, prioritizing verified working system ADB or custom configured path.
export let adbPath = 'adb';
const localAdb = getLocalAdbPath();
let customConfiguredAdbPath: string | null = null;

export function setCustomAdbPath(path: string | null): void {
  customConfiguredAdbPath = path;
  if (path) {
    adbPath = path;
  }
}

function resolveAdbPath(): string {
  if (customConfiguredAdbPath && existsSync(customConfiguredAdbPath)) {
    return customConfiguredAdbPath;
  }

  const standardPaths = [
    '/opt/bin/adb',
    '/opt/sbin/adb',
    '/usr/syno/bin/adb',
    '/var/packages/android-tools/target/bin/adb',
    '/usr/local/bin/adb',
    '/usr/bin/adb',
    '/bin/adb',
    '/opt/homebrew/bin/adb',
    localAdb,
  ];

  for (const p of standardPaths) {
    if (existsSync(p)) {
      return p;
    }
  }

  return 'adb';
}

export async function resolveWorkingAdbPath(customCandidate?: string): Promise<string> {
  const custom = customCandidate || customConfiguredAdbPath;
  if (custom && (await isAdbExecutable(custom))) {
    adbPath = custom;
    return custom;
  }

  const candidates = [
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
  ];

  for (const p of candidates) {
    if (p === 'adb' || existsSync(p)) {
      if (await isAdbExecutable(p)) {
        adbPath = p;
        return p;
      }
    }
  }

  adbPath = resolveAdbPath();
  return adbPath;
}

adbPath = resolveAdbPath();

export interface ADBMediaState {
  appPackage?: string;
  playbackState: 'PLAYING' | 'PAUSED' | 'BUFFERING' | 'ERROR' | 'UNKNOWN';
}

export class ADBClient extends EventEmitter {
  public ip: string;
  public port: number;
  public endpoint: string;
  public isConnected: boolean = false;
  private pollingInterval: NodeJS.Timeout | null = null;
  public targetIdentifier: string | null = null;
  private log: (message: string, isError?: boolean) => void;
  private lastAdbWarningTime: number = 0;
  private adbInstallAttempted: boolean = false;
  private lastConnectAttemptTime: number = 0;
  private isPollInFlight: boolean = false;

  constructor(
    ip: string,
    port: number = 43747,
    log?: (message: string, isError?: boolean) => void,
    customAdb?: string,
  ) {
    super();
    this.ip = ip;
    this.port = port;
    this.endpoint = `${ip}:${port}`;
    if (customAdb) {
      setCustomAdbPath(customAdb);
    }
    this.log =
      log ||
      ((msg, isErr) => (isErr ? console.error(msg) : console.log(msg)));
  }

  private async findTargetIdentifier(): Promise<string | null> {
    try {
      const { stdout } = await execAsync(`"${adbPath}" devices -l`, { timeout: 4000 });
      const lines = stdout
        .split('\n')
        .filter((l) => l.includes('device ') && !l.startsWith('List'));

      for (const line of lines) {
        const match = line.match(/^(\S+)\s+device/);
        if (match) {
          const id = match[1];
          if (id === this.endpoint || id === `${this.ip}:${this.port}`) {
            return id;
          }
          if (id.startsWith(this.ip)) {
            return id;
          }
          // Try matching by route IP
          try {
            const { stdout: ipOut } = await execAsync(
              `"${adbPath}" -s ${id} shell ip route | grep src | awk '{print $9}'`,
              { timeout: 3000 },
            );
            if (ipOut.trim() === this.ip) {
              return id;
            }
          } catch {
            /* ignore */
          }
        }
      }
    } catch {
      /* ignore */
    }
    return null;
  }

  private async isAdbReady(): Promise<boolean> {
    if (await isAdbExecutable(adbPath)) {
      return true;
    }

    if (!this.adbInstallAttempted) {
      this.adbInstallAttempted = true;
      this.log('ADB not found or not executable. Attempting to install or locate ADB...');
      const installed = await installAdb(this.log);
      if (installed) {
        adbPath = await resolveWorkingAdbPath();
        return true;
      }
    }

    adbPath = await resolveWorkingAdbPath();
    return await isAdbExecutable(adbPath);
  }

  public async connect(): Promise<boolean> {
    const now = Date.now();
    if (now - this.lastConnectAttemptTime < 4000) {
      return this.isConnected;
    }
    this.lastConnectAttemptTime = now;

    if (!(await this.isAdbReady())) {
      if (now - this.lastAdbWarningTime > 60000) {
        this.log('ADB binary not executable; skipping ADB features until ADB is available.', true);
        this.lastAdbWarningTime = now;
      }
      return false;
    }

    // Refresh working path
    adbPath = await resolveWorkingAdbPath();

    if (!this.isConnected) {
      this.log(`ADB is ready: ${adbPath}`);
    }

    // 1. Check if device is already listed in `adb devices -l`
    const existing = await this.findTargetIdentifier();
    if (existing) {
      this.targetIdentifier = existing;
      if (!this.isConnected) {
        this.isConnected = true;
        this.log(`ADB connected to target: ${this.targetIdentifier}`);
        this.emit('connected');
        this.startPolling();
        
        // Ensure TV keeps Wi-Fi alive during sleep
        this.applySleepPolicies();
      }
      return true;
    }

    // 2. Connect to primary endpoint (e.g. dynamic port or 5555)
    try {
      const { stdout } = await execAsync(
        `"${adbPath}" connect ${this.endpoint}`,
        { timeout: 8000 },
      );
      if (stdout.includes('connected to') || stdout.includes('already connected')) {
        this.targetIdentifier = this.endpoint;
        this.isConnected = true;
        this.log(`ADB connected to ${this.endpoint}`);
        this.emit('connected');
        this.startPolling();
        this.applySleepPolicies();
        return true;
      }
    } catch (e: any) {
      this.log(`Initial ADB connection failed: ${e.message}`);
    }

    // 3. Fallback to permanent port 5555 if different from primary endpoint
    if (this.port !== 5555) {
      try {
        const { stdout: fbOut } = await execAsync(
          `"${adbPath}" connect ${this.ip}:5555`,
          { timeout: 6000 },
        );
        if (fbOut.includes('connected to') || fbOut.includes('already connected')) {
          this.targetIdentifier = `${this.ip}:5555`;
          this.isConnected = true;
          this.log(`ADB connected to fallback 5555: ${this.ip}:5555`);
          this.emit('connected');
          this.startPolling();
          this.applySleepPolicies();
          return true;
        }
      } catch {
        /* ignore */
      }
    }

    return false;
  }

  private async applySleepPolicies(): Promise<void> {
    if (!this.targetIdentifier) {
      return;
    }
    try {
      await execAsync(`"${adbPath}" -s ${this.targetIdentifier} shell settings put global wifi_sleep_policy 2`, { timeout: 4000 });
      await execAsync(`"${adbPath}" -s ${this.targetIdentifier} shell settings put global stay_on_while_plugged_in 3`, { timeout: 4000 });
    } catch {
      /* ignore */
    }
  }

  public async pair(pairingEndpoint: string, code: string): Promise<boolean> {
    if (!(await this.isAdbReady())) {
      return false;
    }

    try {
      const { stdout } = await execAsync(
        `"${adbPath}" pair ${pairingEndpoint} ${code}`,
        { timeout: 10000 },
      );
      if (stdout.includes('Successfully paired')) {
        this.log(`Successfully paired with ${pairingEndpoint}`);
        return true;
      }
      this.log(`Pairing response: ${stdout}`);
      return false;
    } catch (e: any) {
      this.log(`Pairing failed: ${e.message}`, true);
      return false;
    }
  }

  public startPolling(intervalMs: number = 3000): void {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
    }

    const pollOnce = async () => {
      if (this.isPollInFlight) {
        return;
      }
      this.isPollInFlight = true;
      try {
        const state = await this.getMediaState();
        if (state) {
          this.emit('mediaState', state);
        }
      } catch (e: any) {
        this.log(`Media state poll error: ${e.message}`);
      } finally {
        this.isPollInFlight = false;
      }
    };

    void pollOnce();
    this.pollingInterval = setInterval(pollOnce, intervalMs);
  }

  public stopPolling(): void {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
    }
  }

  public async getMediaState(): Promise<ADBMediaState | null> {
    if (!this.isConnected) {
      const ok = await this.connect();
      if (!ok) {
        return null;
      }
    }

    const target = this.targetIdentifier || this.endpoint;

    try {
      const { stdout } = await execAsync(
        `"${adbPath}" -s ${target} shell dumpsys media_session`,
        { timeout: 5000 },
      );

      return this.parseMediaSession(stdout);
    } catch (e: any) {
      this.log(`dumpsys media_session failed: ${e.message}`);
      this.isConnected = false;
      this.targetIdentifier = null;
      return null;
    }
  }

  private extractPlaybackStateFromText(text: string): 'PLAYING' | 'PAUSED' | 'BUFFERING' | 'ERROR' | 'UNKNOWN' {
    // Supports both Android <=13 (`state=3`) and Android 14+ (`state=PLAYING(3)`)
    const numericMatch = text.match(/state=(?:[A-Z_]+\()?(\d+)/);
    if (numericMatch) {
      return this.mapPlaybackState(parseInt(numericMatch[1], 10));
    }

    const namedMatch = text.match(/state=(PLAYING|PAUSED|BUFFERING|CONNECTING|ERROR|STOPPED|NONE)\b/);
    if (namedMatch) {
      switch (namedMatch[1]) {
      case 'PLAYING':
        return 'PLAYING';
      case 'PAUSED':
        return 'PAUSED';
      case 'BUFFERING':
      case 'CONNECTING':
        return 'BUFFERING';
      case 'ERROR':
        return 'ERROR';
      default:
        return 'UNKNOWN';
      }
    }

    return 'UNKNOWN';
  }

  public parseMediaSession(output: string): ADBMediaState | null {
    if (!output) {
      return null;
    }

    const lines = output.split('\n');
    let bestPlaybackState: 'PLAYING' | 'PAUSED' | 'BUFFERING' | 'ERROR' | 'UNKNOWN' = 'UNKNOWN';
    let bestPackage: string | undefined = undefined;

    let inRecord = false;
    let currentPkg: string | undefined = undefined;
    let currentPlaybackState: 'PLAYING' | 'PAUSED' | 'BUFFERING' | 'ERROR' | 'UNKNOWN' = 'UNKNOWN';

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // Detect session start across Android versions
      if (line.includes('Record ') || line.includes('MediaSessionRecord') || /\(userId=\d+\)/.test(line)) {
        inRecord = true;
        currentPkg = undefined;
        currentPlaybackState = 'UNKNOWN';

        const pkgMatch = line.match(/(?:package|pkg)=([a-zA-Z0-9._]+)/);
        if (pkgMatch) {
          currentPkg = pkgMatch[1];
        }
      }

      if (inRecord || line.includes('state=PlaybackState {') || line.includes('PlaybackState [')) {
        if (!currentPkg) {
          const pkgMatch = line.match(/(?:package|pkg)=([a-zA-Z0-9._]+)/);
          if (pkgMatch) {
            currentPkg = pkgMatch[1];
          }
        }

        if (line.includes('state=PlaybackState {') || line.includes('PlaybackState [') || line.includes('state=')) {
          const parsed = this.extractPlaybackStateFromText(line);
          if (parsed !== 'UNKNOWN') {
            currentPlaybackState = parsed;
          }
        }

        // Prioritize PLAYING
        if (currentPlaybackState === 'PLAYING') {
          bestPlaybackState = 'PLAYING';
          if (currentPkg) {
            bestPackage = currentPkg;
          }
          break;
        }

        if (currentPlaybackState === 'PAUSED' && (bestPlaybackState as string) !== 'PLAYING') {
          bestPlaybackState = 'PAUSED';
          if (currentPkg) {
            bestPackage = currentPkg;
          }
        }
      }
    }

    if (bestPlaybackState === 'UNKNOWN') {
      const matches = output.matchAll(/state=PlaybackState \{[^}]+\}/g);
      for (const m of matches) {
        const parsed = this.extractPlaybackStateFromText(m[0]);
        if (parsed === 'PLAYING') {
          bestPlaybackState = 'PLAYING';
          break;
        }
        if (parsed === 'PAUSED') {
          bestPlaybackState = 'PAUSED';
        }
      }
    }

    return {
      playbackState: bestPlaybackState,
      appPackage: bestPackage,
    };
  }

  private mapPlaybackState(code: number): 'PLAYING' | 'PAUSED' | 'BUFFERING' | 'ERROR' | 'UNKNOWN' {
    switch (code) {
    case 3:
      return 'PLAYING';
    case 2:
      return 'PAUSED';
    case 6:
    case 8:
      return 'BUFFERING';
    case 7:
      return 'ERROR';
    default:
      return 'UNKNOWN';
    }
  }

  public async sendKey(keyCode: number): Promise<boolean> {
    if (!this.isConnected) {
      const ok = await this.connect();
      if (!ok) {
        return false;
      }
    }

    const target = this.targetIdentifier || this.endpoint;

    try {
      await execAsync(`"${adbPath}" -s ${target} shell input keyevent ${keyCode}`, { timeout: 4000 });
      return true;
    } catch (e: any) {
      this.log(`Failed to send keycode ${keyCode}: ${e.message}`, true);
      return false;
    }
  }

  public async powerOn(): Promise<boolean> {
    if (!this.isConnected) {
      const ok = await this.connect();
      if (!ok) {
        return false;
      }
    }

    const target = this.targetIdentifier || this.endpoint;

    try {
      await execAsync(`"${adbPath}" -s ${target} shell input keyevent 224`, { timeout: 4000 });
      return true;
    } catch {
      return false;
    }
  }

  public async powerOff(): Promise<boolean> {
    if (!this.isConnected) {
      const ok = await this.connect();
      if (!ok) {
        return false;
      }
    }

    const target = this.targetIdentifier || this.endpoint;

    try {
      await execAsync(`"${adbPath}" -s ${target} shell input keyevent 223`, { timeout: 4000 });
      return true;
    } catch {
      return false;
    }
  }

  public async getPowerState(): Promise<boolean | null> {
    if (!this.isConnected) {
      const ok = await this.connect();
      if (!ok) {
        return null;
      }
    }

    const target = this.targetIdentifier || this.endpoint;

    try {
      const { stdout } = await execAsync(
        `"${adbPath}" -s ${target} shell dumpsys power | grep -E "mWakefulness=|Display Power: state="`,
        { timeout: 3000 },
      );
      if (stdout.includes('mWakefulness=Awake') || stdout.includes('Display Power: state=ON')) {
        return true;
      }
      if (stdout.includes('mWakefulness=Asleep') || stdout.includes('Display Power: state=OFF')) {
        return false;
      }
      return null;
    } catch {
      return null;
    }
  }
}
