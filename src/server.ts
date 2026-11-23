import { createBackend } from './backend.ts';
import { loadConfig } from './config.ts';

try {
  const host = '0.0.0.0';
  const config = loadConfig({ ...process.env, PORT: process.env.PORT ?? '10000' });
  const server = createBackend(config);
  server.on('error', (error: NodeJS.ErrnoException) => {
    console.error(`Quick Desk could not start (${error.code ?? 'server error'})`);
    process.exitCode = 1;
  });
  server.listen(config.port, host, () => {
    console.log(`Quick Desk listening on http://${host}:${config.port}`);
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Quick Desk configuration failed');
  process.exitCode = 1;
}
