'use strict';

const { Device } = require('homey');

// State is pushed by the app's poll loop (see app.js _updateDevices). The device itself just
// declares its capabilities and marks itself unavailable until the first poll fills them in.
class WifiClientDevice extends Device {
  async onInit() {
    for (const cap of ['connected', 'ssid', 'access_point', 'client_ip']) {
      if (!this.hasCapability(cap)) await this.addCapability(cap).catch(() => {});
    }
    this.log(`Wi-Fi client ${this.getData().id} ready`);
  }
}

module.exports = WifiClientDevice;
