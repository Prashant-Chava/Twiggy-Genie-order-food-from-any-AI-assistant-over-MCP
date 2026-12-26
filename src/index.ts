import { createApp } from './app.js';
import { env } from './config/env.js';
import { runMigrations } from './db/migrate.js';
import { startOrderSimulator, stopOrderSimulator } from './services/simulator.service.js';

async function main() {
  await runMigrations();
  const app = createApp();
  startOrderSimulator();

  const server = app.listen(env.PORT, () => {
    console.log(`Twiggy Genie server listening on port ${env.PORT}`);
  });

  const shutdown = () => {
    stopOrderSimulator();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
