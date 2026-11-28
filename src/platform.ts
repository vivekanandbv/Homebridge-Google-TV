/* eslint-disable @typescript-eslint/no-explicit-any */
import { API, DynamicPlatformPlugin, Logger, PlatformAccessory, PlatformConfig, Service, Characteristic } from 'homebridge';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import { TelevisionAccessory } from './homekit/TelevisionAccessory.js';
import { DiscoveryEngine, DiscoveredDevice } from './discovery/mdns.js';
import { setCustomAdbPath } from './cast/ADBClient.js';

export class ADBCastPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  public readonly accessories: Map<string, PlatformAccessory> = new Map();
  public readonly tvAccessories: Map<string, TelevisionAccessory> = new Map();
  private discovery: DiscoveryEngine;
  private activeDevicesByIp: Set<string> = new Set();

  constructor(
    public readonly log: Logger,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = this.api.hap.Service;
    this.Characteristic = this.api.hap.Characteristic;

    this.log.debug('Finished initializing platform:', this.config.name);
    if (this.config.adbPath) {
      setCustomAdbPath(this.config.adbPath);
    }

    this.discovery = new DiscoveryEngine();

    this.api.on('didFinishLaunching', () => {
      this.log.debug('Executed didFinishLaunching callback');
      
      const devices = this.config.devices || [];
      const validBulbUuids = new Set<string>();

      // 1. Identify all valid lightbulb UUIDs for configured devices with ADB enabled
      for (const device of devices) {
        if (device.ip && device.adbIpPort && !device.disableVolumeBulb) {
          const deviceId = device.id || (device.ip + '_static');
          const bulbUuid = this.api.hap.uuid.generate(deviceId + '_volbulb_v1');
          validBulbUuids.add(bulbUuid);
        }
      }

      // 2. Remove orphaned, unconfigured, or disabled cached accessories
      for (const [uuid, cachedAccessory] of this.accessories.entries()) {
        if (!validBulbUuids.has(uuid)) {
          this.log.info(`[Platform] Removing unconfigured or disabled cached accessory: ${cachedAccessory.displayName}`);
          try {
            this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [cachedAccessory]);
          } catch (e) {
            this.log.debug(`Failed to unregister accessory ${cachedAccessory.displayName}:`, e);
          }
          this.accessories.delete(uuid);
        }
      }

      // 3. Initialize explicitly configured devices
      for (const device of devices) {
        if (device.ip) {
          this.log.info(`[Platform] Initializing configured device on startup: ${device.name || 'Google TV'} (${device.ip})`);
          this.setupConfiguredDevice(device);
        }
      }

      // 4. Listen for mDNS updates ONLY for configured devices (do not auto-add random LAN devices)
      this.discovery.on('device_updated', this.onDeviceUpdated.bind(this));
      this.discovery.on('device_discovered', (discovered: DiscoveredDevice) => {
        const match = devices.find((d: any) => {
          if (d.ip === discovered.ip) {
            return true;
          }
          if (d.id && discovered.id) {
            return d.id === discovered.id || discovered.id.endsWith(d.id) || d.id.endsWith(discovered.id);
          }
          return false;
        });
        if (match) {
          this.onDeviceUpdated(discovered);
        } else {
          this.log.debug(`[Platform] Ignoring unconfigured Cast device on network: ${discovered.name} (${discovered.ip})`);
        }
      });
      this.discovery.start();
    });
  }

  configureAccessory(accessory: PlatformAccessory) {
    this.log.info('Loading accessory from cache:', accessory.displayName);
    this.accessories.set(accessory.UUID, accessory);
  }

  /**
   * Map config category string to HomeKit Categories value.
   * Adapted from homebridge-chromecast-google-tv by rubenRP (Apache-2.0 License).
   * https://github.com/rubenRP/homebridge-chromecast-google-tv
   */
  public getCategoryFromConfig(categoryConfig?: string): number {
    switch (categoryConfig) {
    case 'TV_STREAMING_STICK':
      return this.api.hap.Categories.TV_STREAMING_STICK;
    case 'TV_SET_TOP_BOX':
      return this.api.hap.Categories.TV_SET_TOP_BOX;
    case 'APPLE_TV':
      return this.api.hap.Categories.APPLE_TV;
    case 'TELEVISION':
    default:
      return this.api.hap.Categories.TELEVISION;
    }
  }

  setupConfiguredDevice(device: any) {
    if (this.activeDevicesByIp.has(device.ip)) {
      return;
    }
    this.activeDevicesByIp.add(device.ip);

    const deviceId = device.id || (device.ip + '_static');
    const displayName = device.name || 'Google TV';

    // 1. Setup the TV Accessory (External) with configured category/icon
    const categoryValue = this.getCategoryFromConfig(device.category);
    const tvUuid = this.api.hap.uuid.generate(deviceId + '_tv_v4');
    const tvAccessory = new this.api.platformAccessory(displayName, tvUuid, categoryValue);
    tvAccessory.category = categoryValue;
    tvAccessory.context.device = {
      id: deviceId,
      name: displayName,
      ip: device.ip,
      category: device.category || 'TELEVISION',
    };

    // 2. Setup the Volume Dimmer Lightbulb (Bridged) only if ADB is configured and not disabled
    let bulbAccessory: PlatformAccessory | undefined;
    if (device.adbIpPort && !device.disableVolumeBulb) {
      const bulbUuid = this.api.hap.uuid.generate(deviceId + '_volbulb_v1');
      bulbAccessory = this.accessories.get(bulbUuid);

      if (!bulbAccessory) {
        this.log.info('Adding Volume Dimmer Lightbulb:', displayName + ' Volume');
        bulbAccessory = new this.api.platformAccessory(displayName + ' Volume', bulbUuid, this.api.hap.Categories.LIGHTBULB);
        bulbAccessory.context.device = { id: deviceId, name: displayName + ' Volume', ip: device.ip };
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [bulbAccessory]);
        this.accessories.set(bulbUuid, bulbAccessory);
      } else {
        this.log.info('Restoring Volume Dimmer Lightbulb from cache:', bulbAccessory.displayName);
        bulbAccessory.context.device = { id: deviceId, name: displayName + ' Volume', ip: device.ip };
        this.api.updatePlatformAccessories([bulbAccessory]);
      }
    }

    const tvAccObj = new TelevisionAccessory(this, tvAccessory, bulbAccessory, device.ip);
    this.tvAccessories.set(deviceId, tvAccObj);

    try {
      this.api.publishExternalAccessories(PLUGIN_NAME, [tvAccessory]);
    } catch (e) {
      this.log.error('Failed to publish external TV accessory:', e);
    }
  }

  onDeviceUpdated(device: DiscoveredDevice) {
    this.log.info(`[Platform] Device updated via mDNS: ${device.name} (IP: ${device.ip}, ADB Port: ${device.adbPort || 'N/A'})`);
    
    // Find if we have an active TelevisionAccessory for this device ID, suffix/prefix match, or IP
    let tvAcc = this.tvAccessories.get(device.id);
    if (!tvAcc) {
      for (const [id, acc] of this.tvAccessories.entries()) {
        if (id === device.id || device.id.endsWith(id) || id.endsWith(device.id) || acc.getPreviousIp() === device.ip) {
          tvAcc = acc;
          break;
        }
      }
    }
    if (tvAcc) {
      tvAcc.updateIpAndPort(device.ip, device.adbPort);
    }
  }
}
