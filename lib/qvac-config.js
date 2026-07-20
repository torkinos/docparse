// Must be imported before anything that touches @qvac/sdk: points the SDK at
// our config (quiet info logging) unless the user already set their own.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (!process.env.QVAC_CONFIG_PATH) {
  process.env.QVAC_CONFIG_PATH = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'qvac.config.json'
  );
}
