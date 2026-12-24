/* eslint-disable @typescript-eslint/no-explicit-any */
import './protoFix.js';
import { PersistentClient, createPlatform, DefaultMediaApp, ReceiverController } from '@foxxmd/chromecast-client';
import { EventEmitter } from 'events';

export class CastClient extends EventEmitter {
  private client: PersistentClient;
  private platform: any;
  public ip: string;
  public isConnected = false;
  private heartbeatTimer?: NodeJS.Timeout;
  private lastVolume = { level: 0.5, muted: false };

  constructor(ip: string) {
    super();
    this.ip = ip;
    this.client = this.createPersistentClient(ip);

    // Start 15s Heartbeat Ping to prevent Chromecast idle TLS socket timeout in sleep/standby
    this.startHeartbeat();
  }

  private createPersistentClient(ip: string): PersistentClient {
    const client = new PersistentClient({ host: ip, retryDelay: 5000, timeout: 5000 });

    client.on('connect', async () => {
      this.isConnected = true;
      try {
        this.platform = await createPlatform(client);
      } catch {
        // Platform re-creation will retry on next command
      }
      this.emit('connect');
    });

    client.on('close', () => {
      this.isConnected = false;
      this.emit('close');
    });

    client.on('error', (err) => {
      this.isConnected = false;
      this.emit('error', err);
    });

    return client;
  }

  updateIp(newIp: string) {
    if (this.ip === newIp) {
      return;
    }
    this.ip = newIp;
    this.isConnected = false;
    if (this.platform) {
      try {
        this.platform.close();
      } catch { /* ignore */ }
      this.platform = undefined;
    }
    if (this.client) {
      try {
        this.client.removeAllListeners();
        this.client.close();
      } catch { /* ignore */ }
    }
    this.client = this.createPersistentClient(newIp);
  }

  private startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.isConnected && this.client) {
        try {
          this.client.send(
            'sender-0',
            'receiver-0',
            'urn:x-cast:com.google.cast.tp.heartbeat',
            JSON.stringify({ type: 'PING' }),
          );
        } catch {
          // Socket might be reconnecting
        }
      }
    }, 15000);
  }

  private stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  async connect() {
    try {
      await this.client.connect();
      this.isConnected = true;
      this.platform = await createPlatform(this.client);
    } catch (e) {
      this.isConnected = false;
      throw e;
    }
  }

  async disconnect() {
    this.stopHeartbeat();
    if (this.platform) {
      try {
        this.platform.close();
      } catch { /* ignore */ }
      this.platform = undefined;
    }
    try {
      this.client.close();
    } catch { /* ignore */ }
    this.isConnected = false;
  }

  async powerOn(): Promise<boolean> {
    try {
      if (!this.client || !this.isConnected) {
        return false;
      }
      // Launching DefaultMediaApp triggers HDMI-CEC One Touch Play on Chromecast
      const res = await DefaultMediaApp.launchAndJoin({ client: this.client });
      const unwrapped = res?.unwrapWithErr();
      if (unwrapped?.isOk && unwrapped.value) {
        try {
          unwrapped.value.dispose();
        } catch { /* ignore */ }
        return true;
      }
      return false;
    } catch (e) {
      console.error('[CastClient] Failed to power on via Cast:', e);
      return false;
    }
  }

  async powerOff(onlyAppId?: string) {
    let controller: any = null;
    try {
      if (!this.client || !this.isConnected) {
        return;
      }
      controller = ReceiverController.createReceiver({ client: this.client });
      const statusRes = await controller.getStatus();
      const status = statusRes.unwrapAndThrow();
      const app = status.applications?.[0];
      if (app?.sessionId && (!onlyAppId || app.appId === onlyAppId)) {
        await controller.stop(app.sessionId);
      }
    } catch {
      // Ignored during normal power-off
    } finally {
      if (controller) {
        try {
          controller.dispose();
        } catch { /* ignore */ }
      }
    }
  }

  async getVolume(): Promise<{ level: number, muted: boolean }> {
    if (!this.isConnected || !this.platform) {
      return this.lastVolume;
    }

    try {
      const vol = await Promise.race([
        this.platform.getVolume(),
        new Promise<null>((_, reject) => setTimeout(() => reject(new Error('Cast getVolume timeout')), 2500)),
      ]);
      if (vol && vol.value && vol.value.value) {
        this.lastVolume = {
          level: vol.value.value.level,
          muted: vol.value.value.muted,
        };
      }
      return this.lastVolume;
    } catch {
      // Return last known volume when device is in semi-sleep or socket is cycling
      return this.lastVolume;
    }
  }

  async setVolume(level: number): Promise<void> {
    if (!this.platform || !this.isConnected) {
      return;
    }
    try {
      const clamped = Math.max(0, Math.min(1, level));
      await this.platform.setVolume({ level: clamped });
      this.lastVolume.level = clamped;
    } catch (e) {
      console.error('[CastClient] setVolume error:', e);
    }
  }

  async setMuted(muted: boolean): Promise<void> {
    if (!this.platform || !this.isConnected) {
      return;
    }
    try {
      await this.platform.setVolume({ mute: muted });
      this.lastVolume.muted = muted;
    } catch (e) {
      console.error('[CastClient] setMuted error:', e);
    }
  }

  async getStatus(): Promise<any> {
    if (!this.platform || !this.isConnected) {
      return null;
    }
    try {
      return await Promise.race([
        this.platform.getStatus(),
        new Promise<null>((_, reject) => setTimeout(() => reject(new Error('Cast getStatus timeout')), 2500)),
      ]);
    } catch {
      return null;
    }
  }

  async setPlayPause(play: boolean): Promise<boolean> {
    if (!this.client || !this.isConnected) {
      return false;
    }

    let mediaController: any = null;
    try {
      const joinResult = await Promise.race([
        DefaultMediaApp.join({ client: this.client }),
        new Promise<null>((_, reject) => setTimeout(() => reject(new Error('Cast join timeout')), 2000)),
      ]);
      if (!joinResult) {
        return false;
      }

      const unwrapped = joinResult.unwrapWithErr();
      if (!unwrapped.isOk || !unwrapped.value) {
        return false;
      }

      mediaController = unwrapped.value;
      const statusRes = await Promise.race([
        mediaController.getStatus(),
        new Promise<null>((_, reject) => setTimeout(() => reject(new Error('Cast media getStatus timeout')), 2000)),
      ]);
      const mediaStatus = statusRes?.unwrapWithErr();
      if (!mediaStatus?.isOk || !mediaStatus.value || !mediaStatus.value.mediaSessionId) {
        return false;
      }

      const actionRes = await Promise.race([
        play ? mediaController.play() : mediaController.pause(),
        new Promise<null>((_, reject) => setTimeout(() => reject(new Error('Cast play/pause timeout')), 2000)),
      ]);
      const actionUnwrapped = actionRes?.unwrapWithErr();
      return Boolean(actionUnwrapped?.isOk);
    } catch {
      return false;
    } finally {
      if (mediaController) {
        try {
          mediaController.dispose();
        } catch { /* ignore */ }
      }
    }
  }
}
