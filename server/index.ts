import 'dotenv/config';
import path from 'node:path';
import { createApp } from './app.js';
import { loadEnvDefaults } from './config.js';

const envDefaults = loadEnvDefaults();
const clientDistDir = path.resolve(process.cwd(), 'dist', 'client');

const instance = createApp({
  envDefaults,
  clientDistDir,
  startScheduler: true,
});

const server = instance.app.listen(envDefaults.port, envDefaults.host, () => {
  console.log(`PlexBrainz server listening on http://${envDefaults.host}:${envDefaults.port}`);
});

function shutdown(signal: string): void {
  console.log(`\n[PlexBrainz] Received ${signal}, shutting down cleanly...`);
  server.close(() => {
    instance.close();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
