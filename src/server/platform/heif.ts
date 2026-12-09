import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { currentHost, type Host } from './host.ts';
import { execFile } from './test-process.ts';

const run = promisify(execFile);
const sips = '/usr/bin/sips';

/** Writes `to` as a JPEG of the picture at `from`; `longEdge` scales it down to fit. */
export type JpegConverter = (from: string, to: string, longEdge?: number) => Promise<void>;

/**
 * A photo from an iPhone or AirDrop is HEIC, which no executor takes. On macOS it becomes a JPEG on this computer
 * with the system's own sips; Windows and Linux keep it as a file, as before.
 */
export function heifToJpeg(host: Host = currentHost(), exists = existsSync): JpegConverter | undefined {
  if (host.platform !== 'darwin' || !exists(sips)) return undefined;
  return async (from, to, longEdge) => {
    await run(sips, sipsArguments(from, to, longEdge), { timeout: 60_000, windowsHide: true });
  };
}

/** sips' arguments for a JPEG of quality 90, scaled to fit `longEdge` when given. */
export function sipsArguments(from: string, to: string, longEdge?: number): string[] {
  return [
    '-s',
    'format',
    'jpeg',
    '-s',
    'formatOptions',
    '90',
    ...(longEdge ? ['-Z', String(longEdge)] : []),
    from,
    '--out',
    to,
  ];
}

// ISO base media file brands of HEIF stills and sequences, as cameras and AirDrop write them.
const heifBrands = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1', 'heif']);

/** An HEIC or HEIF file by its first bytes: a `ftyp` box whose major brand is one of HEIF's. */
export function heifPhoto(header: Buffer): boolean {
  return (
    header.length >= 12 && header.toString('ascii', 4, 8) === 'ftyp' && heifBrands.has(header.toString('ascii', 8, 12))
  );
}
