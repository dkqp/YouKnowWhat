import { createOperatorAuth } from '../src/operator-auth.mjs';

process.umask(0o077);
const path = process.env.ADMIN_DB_PATH || './data/admin.sqlite';
const admin = createOperatorAuth(path);
try {
  const created = await admin.initialize(process.argv[2] || 'admin');
  console.log(created ? 'Administrator created. The owner can retrieve the initial password through the private console or the owner-only .initial file.' : 'An administrator already exists.');
} finally {
  admin.close();
}
