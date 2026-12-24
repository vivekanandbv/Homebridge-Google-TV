/* eslint-disable @typescript-eslint/no-explicit-any */
import { AndroidRemote, RemoteKeyCode } from 'androidtv-remote';
import { EventEmitter } from 'events';

export class AndroidTVClient extends EventEmitter {
  private remote: any;
  public ip: string;
  private isConnected = false;
  private pairingCode?: string;
  private cert?: any;
  private options: any;
  private isPowerOnState = false;
  private powerFallbackTimer?: NodeJS.Timeout;

  public get isPowerOn(): boolean {
    return this.isPowerOnState;
  }

  public get isRemoteConnected(): boolean {
    return this.isConnected;
  }

  public get hasValidCert(): boolean {
    return !!(
      this.cert &&
      typeof this.cert.key === 'string' &&
      typeof this.cert.cert === 'string' &&
      this.cert.key.includes('BEGIN') &&
      this.cert.cert.includes('BEGIN')
    );
  }

  constructor(ip: string, pairingCode?: string, cert?: any) {
    super();
    this.ip = ip;
    this.pairingCode = pairingCode;
    this.cert = cert;

    const validCert = this.hasValidCert ? this.cert : {};

    this.options = {
      pairing_port: 6467,
      remote_port: 6466,
      name: 'homebridge-google-tv',
      cert: validCert,
    };

    this.remote = new AndroidRemote(this.ip, this.options);
    this.bindRemoteEvents();
  }

  private bindRemoteEvents() {
    this.remote.on('secret', () => {
      this.emit('pairing_requested');
      if (this.pairingCode) {
        this.remote.sendCode(this.pairingCode);
      } else {
        console.error(`[AndroidTV] Pairing requested for ${this.ip}, but no pairingCode provided in config!`);
      }
    });

    this.remote.on('powered', (powered: boolean) => {
      this.isPowerOnState = powered;
      this.emit('powered', powered);
    });

    this.remote.on('volume', (volume: any) => {
      this.emit('volume', volume);
    });

    this.remote.on('ready', () => {
      this.isConnected = true;
      this.cert = this.remote.getCertificate();
      this.emit('ready', this.cert);
    });

    this.remote.on('unpaired', () => {
      this.isConnected = false;
      this.emit('unpaired');
    });

    this.remote.on('error', (err: any) => {
      const isReject =
        err?.error?.message?.remoteConfigure?.code1 === 622 ||
        err?.error?.value === true ||
        err?.message?.includes('622');
      if (isReject) {
        this.isConnected = false;
        this.emit('unpaired');
      }
      this.emit('error', err);
    });
  }

  updateIp(newIp: string) {
    if (this.ip === newIp) {
      return;
    }
    this.ip = newIp;
    this.disconnect();

    const validCert = this.hasValidCert ? this.cert : {};
    this.options.cert = validCert;
    this.remote = new AndroidRemote(this.ip, this.options);
    this.bindRemoteEvents();
  }

  async connect() {
    if (this.isConnected) {
      return;
    }
    if (!this.hasValidCert) {
      this.isConnected = false;
      return;
    }
    try {
      await this.remote.start();
    } catch (e) {
      this.isConnected = false;
      console.error('[AndroidTV] Start error:', e);
      throw e;
    }
  }

  async disconnect() {
    if (this.powerFallbackTimer) {
      clearTimeout(this.powerFallbackTimer);
      this.powerFallbackTimer = undefined;
    }
    try {
      this.remote.stop();
    } catch { /* ignore */ }
    this.isConnected = false;
  }

  async powerOn(): Promise<boolean> {
    if (!this.isConnected) {
      return false;
    }
    if (this.powerFallbackTimer) {
      clearTimeout(this.powerFallbackTimer);
      this.powerFallbackTimer = undefined;
    }
    try {
      const sent = await this.sendKey(224, 3); // KEYCODE_WAKEUP, RemoteDirection.SHORT
      if (sent) {
        // Wait 2000ms for Chromecast wake/remoteStart before toggling KEYCODE_POWER
        this.powerFallbackTimer = setTimeout(() => {
          this.powerFallbackTimer = undefined;
          if (this.isConnected && !this.isPowerOnState) {
            void this.sendKey(26, 3); // Fallback KEYCODE_POWER, RemoteDirection.SHORT
          }
        }, 2000);
      }
      return sent;
    } catch {
      return false;
    }
  }

  async powerOff(): Promise<boolean> {
    if (!this.isConnected) {
      return false;
    }
    if (this.powerFallbackTimer) {
      clearTimeout(this.powerFallbackTimer);
      this.powerFallbackTimer = undefined;
    }
    try {
      if (!this.isPowerOnState) {
        // Already asleep: send non-toggling KEYCODE_SLEEP so we never wake an off TV
        return await this.sendKey(223, 3);
      }

      // Send KEYCODE_POWER (26) first so Android TV triggers HDMI-CEC <Standby> to turn off the TV
      const sent = await this.sendKey(26, 3);
      if (sent) {
        this.powerFallbackTimer = setTimeout(() => {
          this.powerFallbackTimer = undefined;
          if (this.isConnected && this.isPowerOnState) {
            void this.sendKey(223, 3); // Fallback KEYCODE_SLEEP if still awake
          }
        }, 2000);
      }
      return sent;
    } catch {
      return false;
    }
  }

  async setVolume(level: number) {
    console.log(`[AndroidTV] Requested volume set to ${level}, which is unsupported via standard directional remote API.`);
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async setMuted(muted: boolean): Promise<boolean> {
    return this.sendKey(RemoteKeyCode.KEYCODE_MUTE);
  }

  async sendKey(keyCode: number, direction?: number): Promise<boolean> {
    if (!this.isConnected) {
      return false;
    }
    const tlsClient = this.remote?.remoteManager?.client;
    if (tlsClient && (tlsClient.destroyed || !tlsClient.writable || tlsClient.connecting)) {
      if (tlsClient.destroyed) {
        this.isConnected = false;
      }
      return false;
    }
    try {
      if (direction !== undefined) {
        this.remote.sendKey(keyCode, direction);
      } else {
        this.remote.sendKey(keyCode, 1); // RemoteDirection.START_LONG
        setTimeout(() => {
          try {
            this.remote.sendKey(keyCode, 2); // RemoteDirection.END_LONG
          } catch { /* ignore */ }
        }, 100);
      }
      return true;
    } catch {
      return false;
    }
  }

  async sendAppLink(appLink: string): Promise<boolean> {
    if (!this.isConnected) {
      return false;
    }
    try {
      this.remote.sendAppLink(appLink);
      return true;
    } catch (e: any) {
      console.error('[AndroidTV] sendAppLink error:', e?.message || e);
      return false;
    }
  }
}
