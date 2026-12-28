import { join } from 'node:path';
import { AudioRelay } from './audio-relay.js';
import { ConfigStore } from './config.js';
import { BotRunner } from './runner.js';
import { createWeb } from './web.js';

const port = Number(process.env.PORT || 8790);
const dataDir = process.env.DATA_DIR || './data';
const config = new ConfigStore(dataDir);
const relay = new AudioRelay();
await relay.start();
const runner = new BotRunner(relay, join(dataDir, 'music-index.json'));
const web = createWeb(config, runner);
web.listen(port, () => console.log(`Setup page: http://localhost:${port}`));
void runner.restart(config.settings);

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  web.close();
  web.closeAllConnections();
  await runner.stop();
  relay.stop();
  process.exit(0);
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
