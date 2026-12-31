#!/usr/bin/env node
'use strict';

/**
 * Utility script to generate a bcrypt password hash for ADMIN_PASSWORD_HASH.
 * Usage: npm run hash-password -- "your-strong-password"
 */
const bcrypt = require('bcryptjs');

async function main() {
  const password = process.argv[2];
  if (!password || password.length < 10) {
    console.error('Usage: npm run hash-password -- "<password-at-least-10-chars>"');
    process.exit(1);
  }

  const saltRounds = 12;
  const hash = await bcrypt.hash(password, saltRounds);
  console.log('\nAdd this value to ADMIN_PASSWORD_HASH in your environment variables:\n');
  console.log(hash);
  console.log('');
}

main().catch((err) => {
  console.error('Failed to hash password:', err.message);
  process.exit(1);
});
