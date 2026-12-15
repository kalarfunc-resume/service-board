'use strict';

/**
 * 服务注册表门面：真正的加载/归一化/校验在 `src/services/catalog.js`。
 *
 * 保留这一层是为了让调用方（gatewaymodels / control / server）继续写 `registry.services()`，
 * 不用关心配置是怎么被拆成 data/services/*.json + data/dictionary.json 的。
 * 新代码可以直接 require('./catalog')，少一跳。
 */
const catalog = require('./catalog');

module.exports = {
  CONFIG_PATH: catalog.SERVICES_DIR,
  DICTIONARY_PATH: catalog.DICTIONARY_PATH,
  loadConfig: () => catalog.load().config,
  load: catalog.load,
  services: catalog.services,
  find: catalog.find,
  resolvePort: catalog.resolvePort,
  capabilitiesOf: catalog.capabilitiesOf,
};
