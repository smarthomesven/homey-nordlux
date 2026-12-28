'use strict';

const Homey = require('homey');
const crypto = require('crypto');
const NordluxApi = require('./lib/api');
const HomeyPush = require('./lib/push');

module.exports = class NordluxApp extends Homey.App {

  /**
   * onInit is called when the app is initialized.
   */
  async onInit() {
    this.log('Nordlux has been initialized');
    this.push = new HomeyPush(this);
    await this.push.startPush();
    this._api = new NordluxApi({ log: this.log });
    if (!this.homey.settings.get('indication')) {
      const cloudId = await this.homey.cloud.getHomeyId();
      const hashed = crypto.createHash('md5').update(cloudId).digest('hex');
      this.homey.settings.set('indication', hashed);
    }
    this.homey.setInterval(async () => {
      await this.pollDevices();
    }, 60000); // Poll every minute
    //}, 5000); // poll every 5 seconds for testing
    await this.pollDevices();
  }

  async getLinksData() {
    try {
      const api = new NordluxApi({ log: this.log });
      const token = this.homey.settings.get('token');
      const accountId = this.homey.settings.get('accountId');
      const uniqueIndication = this.homey.settings.get('indication');

      const commonPayload = {
        accountId,
        appCode: "nordlux",
        appVersion: "v2.6.2",
        buildVersion: 137,
        mobileBrand: "samsung",
        mobileModel: "SM-A515F",
        mobileSystemType: "android",
        mobileSystemVersion: "Android 13",
        uniqueIndication,
        version: "v2.0.0",
        token,
      };

      const housesData = await api._post('/smartLight/api/sync/syncHouse', commonPayload);

      if (!housesData || !housesData.houseList) {
        throw new Error('No houses found for the account.');
      }

      // Filter houses that have devices to check
      const validHouses = housesData.houseList.filter(house => house && house.houseId && house.deviceNum >= 1);

      // Fetch house info + device status for all valid houses concurrently
      const housePromises = validHouses.map(async (house) => {
        try {
          const houseInfo = await api._post('smartLight/api/house/getHouseInfo', {
            ...commonPayload,
            houseId: house.houseId,
          });

          if (!houseInfo || !Array.isArray(houseInfo.deviceList)) {
            return [];
          }

          // Fetch status for all devices in this house, same call pollDevices() uses
          let statusByDeviceId = {};
          try {
            const statusData = await api._post('/smartLight/api/device/getDeviceStatus', {
              ...commonPayload,
              houseId: house.houseId,
            });
            this.log('Data:', statusData);
            if (statusData && Array.isArray(statusData.deviceList)) {
              statusByDeviceId = statusData.deviceList.reduce((acc, status) => {
                acc[status.deviceId] = status;
                return acc;
              }, {});
            }
          } catch (statusErr) {
            this.log(`Failed to fetch status for house ${house.houseId}:`, statusErr);
          }

          return houseInfo.deviceList
            .map(device => ({
              tenantName: device.deviceName,
              deviceInfo: {
                displayName: device.deviceName,
                deviceId: device.deviceMac,
                type: device.deviceTypeCode,
              },
              deviceObj: device,
              statusObj: statusByDeviceId[device.deviceId] || null,
            }));
        } catch (err) {
          this.error(`Failed to fetch info for house ${house.houseId}:`, err);
        }
        return [];
      });

      const devicesPerHouse = await Promise.all(housePromises);

      // Flatten all device arrays into a single list
      const allDevices = devicesPerHouse.flat();

      return allDevices;
    } catch (error) {
      return { error: error.message };
    }
  }

  async pollDevices() {
    const api = this._api;
    const token = this.homey.settings.get('token');
    const accountId = this.homey.settings.get('accountId');
    const uniqueIndication = this.homey.settings.get('indication');

    if (!token || !accountId) {
      this.log('No token or accountId found, skipping device polling.');
      return;
    }

    try {
      const drivers = this.homey.drivers.getDrivers();
      let allDevices = [];

      for (const driver of Object.values(drivers)) {
        const devices = driver.getDevices();
        allDevices = allDevices.concat(devices);
      }

      if (!allDevices || allDevices.length === 0) return;
      const houseIds = [...new Set(allDevices.map(device => device.getData().houseId))];

      for (const houseId of houseIds) {
        const payload = {
          accountId,
          appCode: "nordlux",
          appVersion: "v2.6.2",
          buildVersion: 137,
          mobileBrand: "samsung",
          mobileModel: "SM-A515F",
          mobileSystemType: "android",
          mobileSystemVersion: "Android 13",
          uniqueIndication,
          version: "v2.0.0",
          houseId,
          token,
        };

        const houseInfo = await api._post('/smartLight/api/device/getDeviceStatus', payload);
        for (const device of allDevices.filter(d => d.getData().houseId === houseId)) {
          const ringNum = device.getStoreValue('ringNum');
          const deviceId = device.getStoreValue('deviceId') || device.getData().id;
          const deviceStatus = houseInfo.deviceList.find(d => {
            if (d.deviceId !== deviceId) return false;
            if (ringNum === undefined || ringNum === null) return true;
            return d.ringNum === ringNum; // LANDON
          });
          if (deviceStatus) {
            if (deviceStatus.isOnLine !== 1) {
              await device.setUnavailable(this.homey.__('errors.offline'));
              continue;
            } else {
              await device.setAvailable();
            }
            await device.setCapabilityValue('onoff', deviceStatus.power === 1);
            await device.setCapabilityValue('dim', deviceStatus.bri / 100);
            if (device.hasCapability('light_temperature')) {
              await device.setCapabilityValue('light_temperature', (900 - Math.max(801, Math.min(900, deviceStatus.cct))) / 99);
            }
            if (device.hasCapability('light_hue') && deviceStatus.rgb) {
              if (deviceStatus.rgb === '000000' || /^[0-9a-fA-F]{6}$/.test(deviceStatus.rgb) === false) {
                await device.setCapabilityValue('light_mode', "temperature");
              } else {
                const hsv = this._rgbToHsv(deviceStatus.rgb);
                await device.setCapabilityValue('light_mode', "color");
                await device.setCapabilityValue('light_hue', hsv.h);
                await device.setCapabilityValue('light_saturation', hsv.s);
              }
            }
          }
        }
      }
    } catch (error) {
      this.error('Error polling devices:', error);
      
      const drivers = this.homey.drivers.getDrivers();
      for (const driver of Object.values(drivers)) {
        for (const device of driver.getDevices()) {
          await device.setUnavailable(this.homey.__('errors.server'));
        }
      }
    }
  }

  _rgbToHsv(rgbHex) {
    const hex = String(rgbHex).toLowerCase().replace(/[^0-9a-f]/g, '');
    const full = hex.length === 3 ? hex.split('').map(c => c + c).join('') : hex.padEnd(6, '0').slice(0, 6);
    const r = parseInt(full.slice(0, 2), 16) / 255;
    const g = parseInt(full.slice(2, 4), 16) / 255;
    const b = parseInt(full.slice(4, 6), 16) / 255;

    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;

    let h = 0;
    if (d !== 0) {
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h /= 6;
      if (h < 0) h += 1;
    }

    const s = max === 0 ? 0 : d / max;
    return { h, s, v: max };
  }

  async onUninit() {
    this.log('Nordlux is being uninitialized');
    if (this.push) {
      this.push.stopPush();
    } 
  }
};
