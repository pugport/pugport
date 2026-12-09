import { currentHost, type Host } from './host.ts';

/**
 * Whether a file watch notice only says that a folder's times were brought up to date, not that anything changed.
 *
 * Windows: NTFS reports a folder as changed when it only updates the copy of the folder's times kept in its parent, and
 * opening the folder can trigger that (listing a new checkout does, on every first look). Each entry reports its own
 * changes (`rename` when added, removed or renamed, `change` when written), so a folder's own `change` adds nothing.
 * macOS and Linux: a folder notice can stand for changes below it (FSEvents names a folder to mean "rescan here"),
 * so it always counts. A path that cannot be read counts too, and nothing here throws into a watch callback.
 */
export function folderTimeNotice(event: string, directory: string, file: string, host: Host = currentHost()) {
  if (host.platform !== 'win32' || event !== 'change') return false;
  try {
    return host.fs.lstatSync(host.path.join(directory, file), { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
}
