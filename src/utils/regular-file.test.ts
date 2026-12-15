import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRegularFile, readRegularFileSync } from './regular-file.js';
import { readConfigObject, readConfigObjectSync } from './config-layers.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'olregular-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('readRegularFile', () => {
  it('reads a file, also through a link, and throws ENOENT for an absent one', async () => {
    writeFileSync(join(dir, 'a'), 'héllo\n');
    expect(readRegularFileSync(join(dir, 'a'))).toBe('héllo\n');
    expect(await readRegularFile(join(dir, 'a'))).toBe('héllo\n');
    expect(() => readRegularFileSync(join(dir, 'b'))).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    if (process.platform === 'win32') return;
    symlinkSync('a', join(dir, 'link'));
    expect(readRegularFileSync(join(dir, 'link'))).toBe('héllo\n');
    expect(() => readRegularFileSync(join(dir, 'link'), { refuseLink: true })).toThrow();
  });

  it('refuses a folder and a file over the limit', () => {
    mkdirSync(join(dir, 'd'));
    writeFileSync(join(dir, 'big'), 'x'.repeat(11));
    expect(() => readRegularFileSync(join(dir, 'd'))).toThrow();
    expect(() => readRegularFileSync(join(dir, 'big'), { maxBytes: 10 })).toThrow('larger than 10 bytes');
  });

  // Git can carry the link, so a repository can make any name it commits one of these.
  it.skipIf(process.platform === 'win32')('a link to a device, and a FIFO with no writer, are refused at once', async () => {
    symlinkSync('/dev/zero', join(dir, 'zero'));
    execFileSync('mkfifo', [join(dir, 'fifo')]);
    for (const name of ['zero', 'fifo']) {
      expect(() => readRegularFileSync(join(dir, name)), name).toThrow('not a regular file');
      expect(() => readConfigObjectSync(join(dir, name)), name).toThrow('could not be read');
      await expect(readConfigObject(join(dir, name)), name).rejects.toThrow('could not be read');
    }
  });
});
