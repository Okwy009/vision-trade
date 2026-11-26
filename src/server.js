'use strict';
const { buildConfig } = require('./config');
const { createApp } = require('./app');

(async () => {
const config = buildConfig();
const ctx = await createApp(config);
ctx.start();

const server = ctx.app.listen(config.port, () => {
  console.log(`Vision Trade running on http://localhost:${config.port}`);
  console.log(`Providers: market=${config.providers.market} broker=${config.providers.broker} payments=${config.providers.payments}`);
});

const shutdown = () => {
  server.close(() => {
    ctx.stop().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
})().catch((err) => {
  console.error('[startup] failed:', err.message);
  process.exit(1);
});
