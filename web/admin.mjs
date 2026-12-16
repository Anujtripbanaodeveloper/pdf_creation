#!/usr/bin/env node
/*
 * Manages website accounts from this PC, without signing in: for the first admin, or when every
 * admin is locked out. Everything else is done in the website (People & sign-ins).
 *
 *   node --env-file=<file with BLOB_READ_WRITE_TOKEN> web/admin.mjs <command>
 *     list
 *     create <username> [--name "Full Name"] [--staff]   (admin unless --staff)
 *     reset <username>        new temporary password; also unlocks and switches the account on
 *     delete <username>
 *
 * Get the token file with `vercel env pull <file> --environment development` into a folder
 * outside the project, and delete it afterwards. Temporary passwords are printed once.
 */
import { newAccount, hashPassword, tempPassword, publicUser } from './server/auth.mjs';
import { getUser, saveUser, deleteUser, listUsers, USERNAME, StoreConflict } from './server/store.mjs';

const [command, username, ...rest] = process.argv.slice(2);
const flag = (name) => {
  const i = rest.indexOf(name);
  return i >= 0 ? (rest[i + 1] ?? '') : null;
};

function usage(message) {
  if (message) console.error(message);
  console.error('Usage: node --env-file=<env file> web/admin.mjs list | create <username> [--name "Full Name"] [--staff] | reset <username> | delete <username>');
  process.exit(2);
}

if (!process.env.BLOB_READ_WRITE_TOKEN) usage('BLOB_READ_WRITE_TOKEN is not set: pass the env file with --env-file.');
if (!command) usage();
if (command !== 'list' && !USERNAME.test(String(username ?? ''))) usage('Usernames are 2-32 lowercase letters, digits, dots or hyphens, starting with a letter or digit.');

if (command === 'list') {
  const users = (await listUsers()).map(publicUser).sort((a, b) => a.username.localeCompare(b.username));
  if (!users.length) console.log('No accounts yet.');
  for (const u of users) console.log(`${u.username.padEnd(20)} ${u.role.padEnd(6)} ${u.active ? 'active' : 'off'}${u.locked ? ', locked' : ''}${u.mustChange ? ', temporary password' : ''}  (${u.name})`);
} else if (command === 'create') {
  const { user, password } = await newAccount({ username, name: flag('--name') ?? username, role: rest.includes('--staff') ? 'staff' : 'admin' });
  try {
    await saveUser(user, { create: true });
  } catch (e) {
    if (e instanceof StoreConflict) usage(`The username "${username}" is taken.`);
    throw e;
  }
  console.log(`Created ${user.role} ${username}. Temporary password (shown once): ${password}`);
} else if (command === 'reset') {
  const user = await getUser(username);
  if (!user) usage(`No account "${username}".`);
  const password = tempPassword();
  await saveUser({ ...user, hash: await hashPassword(password), mustChange: true, sv: user.sv + 1, fails: 0, lockedUntil: null, active: true });
  console.log(`Reset ${username}. Temporary password (shown once): ${password}`);
} else if (command === 'delete') {
  if (!(await getUser(username))) usage(`No account "${username}".`);
  await deleteUser(username);
  console.log(`Deleted ${username}.`);
} else usage(`Unknown command "${command}".`);
