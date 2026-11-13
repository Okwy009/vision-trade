'use strict';
const { buildConfig } = require('./config');
const { createApp } = require('./app');

const config = buildConfig();
const ctx = createApp(config);
ctx.start();

const server = ctx.app.listen(config.port, () => {
  console.log(`Vision Trade running on http://localhost:${config.port}`);
  console.log(`Providers: market=${config.providers.market} broker=${config.providers.broker} payments=${config.providers.payments}`);
});

const shutdown = () => {
  server.close(() => {
    ctx.stop();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
