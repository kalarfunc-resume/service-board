'use strict';

/** 「打包为应用」对外门面：路由只从这里取，别直接 require 内部文件。 */

const { buildPlan, previewOf, PackError } = require('./plan');
const jobs = require('./jobs');

module.exports = {
  PackError,
  buildPlan,
  previewOf,
  createJob: jobs.createJob,
  getJob: jobs.getJob,
  activeJobs: jobs.activeJobs,
  listPackages: jobs.listPackages,
  removePackage: jobs.removePackage,
  safePackageFile: jobs.safePackageFile,
};
