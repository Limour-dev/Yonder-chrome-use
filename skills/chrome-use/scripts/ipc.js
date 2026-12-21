import { chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const directory = join(homedir(), '.ycu');
export const socketPath = join(directory, 'chrome.sock');

export function checkDirectory(create = false) {
  if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o777) !== 0o700) {
    throw new Error('Expected a private ~/.ycu directory (0700)');
  }
  // sockaddr_un.sun_path includes the terminating NUL. The temporary socket
  // name is exactly as long as chrome.sock.
  const maxBytes = process.platform === 'darwin' ? 103 : 107;
  if (Buffer.byteLength(socketPath) > maxBytes) throw new Error('Unix socket path too long');
  return dir;
}

export function checkSocket() {
  const file = lstatSync(socketPath, { throwIfNoEntry: false });
  if (file && (!file.isSocket() || file.uid !== process.getuid() || (file.mode & 0o777) !== 0o600)) {
    throw new Error('Expected a private chrome.sock (0600)');
  }
  return file;
}

function unlinkOwned(file) {
  const current = lstatSync(socketPath, { throwIfNoEntry: false });
  if (current?.dev === file.dev && current.ino === file.ino && current.isSocket()) unlinkSync(socketPath);
}

async function clearStale() {
  const file = checkSocket();
  if (!file) return;
  const probe = createConnection(socketPath);
  probe.setTimeout(1000, () => probe.destroy(new Error('Socket probe timeout')));
  try {
    await once(probe, 'connect');
    throw new Error('Native Host already connected');
  } catch (error) {
    if (error.code !== 'ECONNREFUSED') throw error;
    unlinkOwned(file);
  } finally {
    probe.destroy();
  }
}

// Serialize stale-file recovery across profiles. Both locks are released by
// the kernel on exit, including SIGKILL in the middle of publishing a socket.
async function startupLock(dir) {
  if (process.platform === 'darwin') {
    // Darwin <sys/fcntl.h>: acquire flock atomically with open(2). Node does
    // not expose O_EXLOCK by name. Never unlink the shared lock inode.
    const O_EXLOCK = 0x20;
    const flags = constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK | O_EXLOCK;
    const fd = openSync(join(directory, 'startup.lock'), flags, 0o600);
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o777) !== 0o600 || file.nlink !== 1) {
        throw new Error('Expected a private startup.lock (0600)');
      }
      return () => closeSync(fd);
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }
  // Keep the same abstract socket name for compatibility with Linux hosts.
  const lock = createServer(socket => socket.destroy());
  lock.listen(`\0ycu-start-${dir.dev}-${dir.ino}`);
  await once(lock, 'listening');
  return () => lock.close();
}

export async function listen(server) {
  const unlock = await startupLock(checkDirectory(true));
  try {
    await clearStale();
    // Node unlinks the bound path unconditionally on close. Publish a hard link
    // instead so that a replacement chrome.sock never gets deleted by libuv.
    const temporary = join(directory, '.' + randomBytes(5).toString('hex'));
    server.listen(temporary);
    await once(server, 'listening');
    chmodSync(temporary, 0o600);
    const file = lstatSync(temporary);
    linkSync(temporary, socketPath);
    unlinkSync(temporary);
    return () => unlinkOwned(file);
  } finally {
    unlock();
  }
}
