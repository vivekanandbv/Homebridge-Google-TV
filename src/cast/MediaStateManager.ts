import { CastClient } from './CastClient.js';
import { AndroidTVClient } from './AndroidTVClient.js';
import { ADBClient, ADBMediaState } from './ADBClient.js';
import { EventEmitter } from 'events';

export type UnifiedPlaybackState = 'PLAYING' | 'PAUSED' | 'BUFFERING' | 'ERROR' | 'UNKNOWN';

export interface TVCapabilities {
  power: 'AndroidTVRemote' | 'UNSUPPORTED';
  volume: 'AndroidTVRemote' | 'Cast' | 'UNSUPPORTED';
  playback: 'Cast' | 'ADB' | 'UNKNOWN';
}

export class MediaStateManager extends EventEmitter {
  private cast: CastClient;
  private remote: AndroidTVClient;
  private adb?: ADBClient;
    
  private castState: UnifiedPlaybackState = 'UNKNOWN';
  private adbState: ADBMediaState = { playbackState: 'UNKNOWN' };
    
  constructor(cast: CastClient, remote: AndroidTVClient, adb?: ADBClient) {
    super();
    this.cast = cast;
    this.remote = remote;
    this.adb = adb;
        
    if (this.adb) {
      const onMediaState = (state: ADBMediaState | null) => {
        if (!state) {
          return;
        }
        const changed = this.adbState.playbackState !== state.playbackState;
        this.adbState = state;
        if (changed) {
          this.emit('state_changed');
        }
      };

      // ADBClient emits 'mediaState'; keep 'media_state' alias for internal callers
      this.adb.on('mediaState', onMediaState);
      this.adb.on('media_state', onMediaState);
            
      // Start polling immediately if ADB is configured
      this.adb.startPolling(3000);

      this.adb.on('connected', () => {
        this.adb?.startPolling(3000);
      });

      this.remote.on('powered', (powered: boolean) => {
        if (!powered && this.adb) {
          this.adbState = { playbackState: 'UNKNOWN' };
          this.emit('state_changed');
        }
      });

      this.remote.on('ready', () => {
        if (this.adb) {
          this.adb.startPolling(3000);
        }
      });
    }
  }
    
  public getResolvedPlaybackState(): { state: UnifiedPlaybackState, source: 'Cast' | 'ADB' | 'UNKNOWN' } {
    // 1. Cast has priority IF it is actively playing a cast session
    if (this.castState === 'PLAYING' || this.castState === 'BUFFERING' || this.castState === 'PAUSED') {
      return { state: this.castState, source: 'Cast' };
    }
        
    // 2. ADB MediaSession for native apps
    if (this.adb && this.adbState.playbackState !== 'UNKNOWN') {
      return { state: this.adbState.playbackState, source: 'ADB' };
    }
        
    // 3. Fallback
    return { state: 'UNKNOWN', source: 'UNKNOWN' };
  }
    
  public async setPower(on: boolean) {
    if (on) {
      await this.remote.powerOn();
    } else {
      await this.remote.powerOff();
    }
  }

  private async sendKeyWithFallback(keyCode: number): Promise<boolean> {
    let sent = false;
    if (this.remote.isRemoteConnected) {
      try {
        sent = await this.remote.sendKey(keyCode);
      } catch {
        sent = false;
      }
    }

    if (!sent && this.adb) {
      try {
        sent = await this.adb.sendKey(keyCode);
      } catch {
        sent = false;
      }
    }

    return sent;
  }
    
  public async setPlayPause(play: boolean) {
    const resolution = this.getResolvedPlaybackState();
    const previousState = resolution.state;

    if (resolution.source === 'Cast') {
      const castOk = await this.cast.setPlayPause(play);
      if (castOk) {
        this.castState = play ? 'PLAYING' : 'PAUSED';
        this.emit('state_changed');
        return;
      }
    }

    // Optimistically update adbState so immediate onGet queries return the expected state
    if (this.adb) {
      this.adbState = {
        ...this.adbState,
        playbackState: play ? 'PLAYING' : 'PAUSED',
      };
      this.emit('state_changed');
    }

    // Use KEYCODE_MEDIA_PLAY_PAUSE (85) for transitions or unknown state (broadest Android TV / Chromecast app support);
    // keep explicit KEYCODE_MEDIA_PLAY (126) / PAUSE (127) when idempotently matching the known state.
    let keyCode = 85; // KEYCODE_MEDIA_PLAY_PAUSE
    if (previousState === 'PLAYING' && play) {
      keyCode = 126; // KEYCODE_MEDIA_PLAY
    } else if (previousState === 'PAUSED' && !play) {
      keyCode = 127; // KEYCODE_MEDIA_PAUSE
    }

    const sent = await this.sendKeyWithFallback(keyCode);
    if (!sent) {
      await this.cast.setPlayPause(play);
    }

    // Query state shortly after to confirm from device and send targeted explicit fallback if needed
    setTimeout(async () => {
      if (!this.adb) {
        return;
      }
      try {
        let state = await this.adb.getMediaState();
        if (state && keyCode === 85) {
          if (previousState === 'PLAYING' && !play && state.playbackState === 'PLAYING') {
            await this.sendKeyWithFallback(127); // Explicit KEYCODE_MEDIA_PAUSE
            await this.cast.setPlayPause(false);
            state = await this.adb.getMediaState();
          } else if (previousState === 'PAUSED' && play && state.playbackState === 'PAUSED') {
            await this.sendKeyWithFallback(126); // Explicit KEYCODE_MEDIA_PLAY
            await this.cast.setPlayPause(true);
            state = await this.adb.getMediaState();
          }
        }
        if (state) {
          this.adb.emit('mediaState', state);
        }
      } catch { /* ignore */ }
    }, 900);
  }
}
