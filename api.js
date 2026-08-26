'use strict';

// Bridge for the settings page. Paths are declared in app.json under "api".
module.exports = {
  async testCredentials({ homey, body }) {
    return homey.app.testCredentials(body);
  },
  async generateToken({ homey, body }) {
    return homey.app.generateToken(body);
  },
  async authStatus({ homey }) {
    return homey.app.getAuthStatus();
  },
  async clearToken({ homey }) {
    return homey.app.clearToken();
  },
  async clearCredentials({ homey }) {
    return homey.app.clearCredentials();
  },
};
