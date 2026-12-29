const defaults = require('./karma.conf.cjs');

module.exports = config => {
  defaults(config);
  // Native workspace specs can run for 90 s before Jasmine reports a result.
  // Keep the transport alive until the test can report its own timeout.
  config.set({ browserNoActivityTimeout: 100000 });
};
