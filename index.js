const { YahooAuth } = require('./auth');
const { YahooClient } = require('./client');

/**
 * Convenience factory: creates a YahooAuth + YahooClient pair.
 *
 * @param {Object} options - { clientId, clientSecret, redirectUri, tokenFile, certsDir, minInterval, userAgent, log }
 * @returns {{ auth: YahooAuth, client: YahooClient }}
 */
function createClient(options = {}) {
  const auth = new YahooAuth(options);
  const client = new YahooClient(auth, options);
  return { auth, client };
}

module.exports = { YahooAuth, YahooClient, createClient };
