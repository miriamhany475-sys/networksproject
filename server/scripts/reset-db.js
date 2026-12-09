// Deletes the chat database (all users, groups and messages) so you can start a clean demo.
//   npm run reset-db
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../src/config.js';

for (const f of ['chat.db', 'chat.db-wal', 'chat.db-shm']) {
  const p = path.join(config.dataDir, f);
  if (fs.existsSync(p)) {
    fs.rmSync(p);
    console.log(`deleted ${p}`);
  }
}
console.log('Database reset. Start the server with: npm start');
