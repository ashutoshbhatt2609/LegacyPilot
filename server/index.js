// Entry point: load configuration, open storage, start the HTTP server.
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { createApp } from './app.js';
import { loadPlugins, listLanguages } from './languages/index.js';

const config = loadConfig();
try {
  await loadPlugins();
} catch (e) {
  console.error(`Could not load the language plugins in LP_PLUGINS: ${e.message}`);
  process.exit(1);
}
const db = openDb(config.dataDir);
const { app, assistant } = createApp({ config, db });

const server = app.listen(config.port, config.host, () => {
  const ai = config.ai.enabled === false
    ? 'turned off (LP_AI=off)'
    : assistant.online
      ? `${assistant.ai} ${config.ai.model}${config.ai.fallbacks ? ' (server-side fallbacks on)' : ''}${config.ai.provider === 'gemini' ? ' - free-tier requests may be used by Google to improve its products' : ''}`
      : config.ai.provider === 'gemini' ? 'Gemini not connected - set GEMINI_API_KEY, then restart' : 'not connected - run `ant auth login` or set ANTHROPIC_API_KEY, then restart';
  console.log(`LegacyPilot listening on ${config.publicUrl}  (bound to ${config.host}:${config.port})`);
  console.log(`  sign-in : ${config.authMode === 'google' ? 'Google' : 'local single-user mode'}`);
  console.log(`  AI      : ${ai}`);
  console.log(`  native  : ${config.allowNativeExec ? 'gfortran builds allowed' : 'off (ALLOW_NATIVE_EXEC)'}`);
  console.log(`  langs   : ${listLanguages().map((l) => (l.builtIn ? l.name : `${l.name} (plugin)`)).join(', ')}`);
  console.log(`  data    : ${config.dataDir}`);
  if (config.authMode === 'local' && !['127.0.0.1', 'localhost', '::1'].includes(config.host)) {
    console.warn(`  warning : local mode has no sign-in and is bound to ${config.host}. Keep the port private to this machine (for example a 127.0.0.1 port mapping) or configure Google sign-in.`);
  }
});
// Keep idle connections open longer than a load balancer's idle timeout
// (Render, AWS ALB: 60 s), so the proxy never reuses a socket we just closed.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 30_000;

const purge = setInterval(() => db.purgeSessions(), 3600_000);
purge.unref();

function shutdown(signal) {
  console.log(`\n${signal} received, shutting down`);
  server.close(() => { db.close(); process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
