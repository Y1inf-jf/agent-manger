import { createServer } from './server.js';

const port = Number(process.env.PORT ?? 4310);
const host = process.env.HOST ?? '127.0.0.1';

async function main() {
  const { app, db } = await createServer();

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[agent-manager/daemon] received ${signal}, shutting down cleanly...`);
    const forceTimer = setTimeout(() => {
      console.error('[agent-manager/daemon] shutdown timed out, forcing exit.');
      process.exit(1);
    }, 8000);
    forceTimer.unref();

    void app
      .close()
      .then(() => {
        clearTimeout(forceTimer);
        process.exit(0);
      })
      .catch((err) => {
        clearTimeout(forceTimer);
        console.error('[agent-manager/daemon] error during shutdown:', err);
        process.exit(1);
      });
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  await app.listen({ port, host });
  console.log(`[agent-manager/daemon] listening at http://${host}:${port} (data: ${db.dataDir})`);
}

main().catch((err) => {
  console.error('[agent-manager/daemon] fatal error:', err);
  process.exit(1);
});
