'use strict';

const { Driver } = require('homey');

class WifiClientDriver extends Driver {
  async onPairListDevices() {
    const api = this.homey.app.api;
    if (!api) throw new Error('Configure your ExtremeCloud IQ login in the app settings first.');
    const clients = await api.getActiveClients();
    return clients.map((c) => ({
      name: c.hostname || String(c.mac_address),
      data: { id: String(c.mac_address) },
    }));
  }
}

module.exports = WifiClientDriver;
