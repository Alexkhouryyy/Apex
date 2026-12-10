const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');

// Resolve the upstream package from Apex, including in a materialized CI bundle.
const localRequire = createRequire(__filename);
const fromApex = createRequire(localRequire.resolve('@apex/ide-bridge/package.json'));
const upstream = pathToFileURL(fromApex.resolve('trash')).href;

module.exports = async path => {
  const { default: trash } = await import(upstream);
  return trash(path, { glob: false });
};
