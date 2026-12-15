'use strict';

/**
 * async 路由包装器：Express 4 不会捕获 Promise 的 reject，
 * 所有 `async (req, res)` 处理函数都要用它包一层，错误才会进统一错误处理中间件。
 */
module.exports = function wrap(handler) {
  return function wrapped(req, res, next) {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
};
