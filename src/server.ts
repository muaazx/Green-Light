import { createApp } from './app.ts';
import { loadConfig } from './config.ts';

try {
  const config = loadConfig();
  const server = createApp(config);
  server.on('error', (error: NodeJS.ErrnoException) => {
    console.error(`Greenline could not start (${error.code ?? 'server error'})`);
    process.exitCode = 1;
  });
  server.listen(config.port, config.host, () => {
    console.log(`Greenline listening on http://${config.host}:${config.port}`);
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Greenline configuration failed');
  process.exitCode = 1;
}
