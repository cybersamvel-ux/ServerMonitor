// Learn more https://docs.expo.dev/guides/customizing-metro
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

/**
 * Packages the app uses only when they're installed (see the try/require
 * around them). Metro resolves every require when bundling, so a missing
 * one would break the whole bundle; it gets an empty module instead.
 */
const OPTIONAL = new Set(['@react-native-firebase/messaging']);

const upstream = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  const resolve = upstream ?? context.resolveRequest;
  if (!OPTIONAL.has(moduleName)) return resolve(context, moduleName, platform);
  try {
    return resolve(context, moduleName, platform);
  } catch {
    return { type: 'empty' };
  }
};

module.exports = config;
