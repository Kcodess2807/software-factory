// Adds the debug IDs that match a production bundle to its uploaded source map.
const { getSentryExpoConfig } = require("@sentry/react-native/metro");

const config = getSentryExpoConfig(__dirname);

// The workspace installs several copies of `@sentry/core`. The SDK corrects its clock in one copy only,
// so logs from the others would be dated days in the past on a phone that has slept.
const sdk = require.resolve("@sentry/react-native");
const { resolveRequest } = config.resolver;
config.resolver.resolveRequest = (context, name, platform) => {
  const from = /^@sentry\/core(?:\/|$)/.test(name)
    ? { ...context, originModulePath: sdk }
    : context;
  return (resolveRequest ?? context.resolveRequest)(from, name, platform);
};

module.exports = config;
