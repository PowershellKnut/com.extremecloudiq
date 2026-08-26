'use strict';

const { Driver } = require('homey');

class AccessPointDriver extends Driver {
  async onPairListDevices() {
    const api = this.homey.app.api;
    if (!api) throw new Error('Configure your ExtremeCloud IQ login in the app settings first.');
    const devices = await api.getDevices();
    return devices
      .filter((d) => d.device_function === 'AP' || !d.device_function)
      .map((d) => ({
        name: d.hostname || String(d.id),
        data: { id: String(d.id) },
      }));
  }
}

module.exports = AccessPointDriver;
