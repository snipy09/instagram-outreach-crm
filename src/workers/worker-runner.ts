import { AccountWorker } from './worker';
import { AccountRegistry } from '../accounts/registry';
import { BrowserEngine } from '../engine/browser';
import { AIBrain } from '../ai/brain';
import { Storage } from '../utils/storage';
import { Logger } from '../utils/logger';
import { config } from '../config';
import path from 'path';

/**
 * Standalone Worker Runner process.
 * Executed in isolated child process via child_process.fork().
 */
async function main() {
  const args = process.argv.slice(2);
  let accountId = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--account' && args[i + 1]) {
      accountId = args[i + 1];
      break;
    }
  }

  if (!accountId) {
    console.error('Missing required argument: --account <id>');
    process.exit(1);
  }

  const logger = new Logger(accountId);
  logger.info(`[ChildWorker] Initializing isolated worker process (PID: ${process.pid})`);

  const registry = AccountRegistry.getInstance();
  registry.discover();
  const acc = registry.get(accountId);

  if (!acc) {
    logger.error(`[ChildWorker] Account "${accountId}" not found in registry`);
    process.exit(1);
  }

  const safetyProfile = acc.safetyProfile || config.safety.profile;
  const accountContext = acc.targeting?.accountContext ?? config.targeting.accountContext;
  const hashtags = acc.targeting?.hashtags?.length ? acc.targeting.hashtags : config.targeting.hashtags;

  const brain = new AIBrain({ accountId, accountContext });
  const storage = new Storage(path.join(config.paths.dataDir, 'accounts', accountId, 'stats.json'));
  const engine = new BrowserEngine(accountId, acc.proxy, acc.deviceProfile);

  const worker = new AccountWorker(
    accountId,
    engine,
    storage,
    logger,
    brain,
    safetyProfile,
    hashtags,
    acc.totpSecret,
    acc.modules
  );

  // Handle IPC commands from parent process
  process.on('message', async (msg: any) => {
    if (msg === 'STOP' || msg?.type === 'STOP') {
      logger.info(`[ChildWorker] Received STOP signal from parent`);
      worker.stop();
      await engine.stop().catch(() => null);
      if (process.send) process.send({ type: 'STATUS', status: 'STOPPED' });
      process.exit(0);
    }
  });

  process.on('SIGINT', async () => {
    worker.stop();
    await engine.stop().catch(() => null);
    process.exit(0);
  });

  if (process.send) {
    process.send({ type: 'STATUS', status: 'RUNNING', pid: process.pid });
  }

  try {
    await worker.start();
  } catch (err: any) {
    logger.error(`[ChildWorker] Worker error: ${err.message}`);
    if (process.send) {
      process.send({ type: 'STATUS', status: 'CRASHED', error: err.message });
    }
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal crash in child worker runner:', err);
  process.exit(1);
});
