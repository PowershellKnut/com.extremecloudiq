'use strict';

const { Device } = require('homey');

class AccessPointDevice extends Device {
  async onInit() {
    for (const cap of ['connected', 'n_clients', 'client_ip']) {
      if (!this.hasCapability(cap)) await this.addCapability(cap).catch(() => {});
    }
    this.log(`Access point ${this.getData().id} ready`);
  }
}

module.exports = AccessPointDevice;
