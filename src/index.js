// @ts-check
import { PLATFORM_NAME } from './config.js';
import { SunriseLightsPlatform } from './platform.js';

/** @param {import('homebridge').API} api */
export default (api) => {
  api.registerPlatform(PLATFORM_NAME, SunriseLightsPlatform);
};
