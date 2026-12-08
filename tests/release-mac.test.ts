import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BUCKET,
  ENTITLEMENTS,
  WRANGLER,
  archiveArgs,
  archiveName,
  bumpInventoryVersion,
  checkRelease,
  checkUploadSigning,
  entitlementsFor,
  gatekeeperAccepts,
  loadSigningKey,
  macSigning,
  manifestBytes,
  notaryOutcome,
  notarySubmitArgs,
  parseArgs,
  signManifest,
  signatureFile,
  uploadPlan,
  uploadRelease,
  verifyManifestSignature,
} from '../scripts/release-mac.mjs';
import { removeTreeOptions } from './helpers/temp-dir.ts';
import { fetchMacManifest } from '../src/server/platform/mac-update.ts';

// A throwaway key pair; the real signing key never enters tests.
const keys = generateKeyPairSync('ed25519');
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const zipBytes = Buffer.from('synthetic archive bytes');
const archive = { sha256: createHash('sha256').update(zipBytes).digest('hex'), size: zipBytes.length };
const releasedAt = '2026-11-14T12:00:00.000Z';

test('the manifest has the agreed field order, URL and no extra bytes', () => {
  const bytes = manifestBytes({ version: '1.2.3', arch: 'arm64', ...archive, releasedAt });
  assert.equal(
    bytes.toString('utf8'),
    `{"version":"1.2.3","url":"https://download.pugport.com/mac/arm64/PugPort-1.2.3-mac-arm64.zip",` +
      `"sha256":"${archive.sha256}","size":${archive.size},"releasedAt":"${releasedAt}"}`,
  );
  assert.equal(archiveName('1.2.3', 'x64'), 'PugPort-1.2.3-mac-x64.zip');
});

test('the signature is one base64 line over the raw manifest bytes and verifies', () => {
  const bytes = manifestBytes({ version: '1.2.3', arch: 'arm64', ...archive, releasedAt });
  const signature = signManifest(bytes, keys.privateKey);
  assert.match(signature, /^[A-Za-z0-9+/]+={0,2}$/);
  assert.equal(Buffer.from(signature, 'base64').length, 64);
  assert.ok(verifyManifestSignature(bytes, signature, publicKey));
  assert.ok(verifyManifestSignature(bytes, `${signature}\n`, publicKey));
  // One changed byte, a different key, or junk text all fail.
  const tampered = Buffer.from(bytes.toString('utf8').replace('1.2.3', '1.2.4'));
  assert.equal(verifyManifestSignature(tampered, signature, publicKey), false);
  assert.equal(verifyManifestSignature(bytes, signature), false);
  assert.equal(verifyManifestSignature(bytes, 'not base64!', publicKey), false);
});

test('checkRelease ties the signed manifest to the exact archive', () => {
  const manifest = manifestBytes({ version: '1.2.3', arch: 'arm64', ...archive, releasedAt });
  const signature = signManifest(manifest, keys.privateKey);
  const input = { manifest, signature, archive, version: '1.2.3', arch: 'arm64', publicKey };
  assert.equal(checkRelease(input).sha256, archive.sha256);
  assert.throws(() => checkRelease({ ...input, archive: { ...archive, size: archive.size + 1 } }), /size/);
  assert.throws(() => checkRelease({ ...input, archive: { ...archive, sha256: '0'.repeat(64) } }), /sha256/);
  assert.throws(() => checkRelease({ ...input, version: '1.2.4' }), /version/);
  assert.throws(() => checkRelease({ ...input, arch: 'x64' }), /URL/);
  assert.throws(() => checkRelease({ ...input, publicKey: undefined }), /signature/);
});

test('loadSigningKey rejects keys that do not pair with the shipped public key', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pugport-release-key-'));
  try {
    const path = join(directory, 'key.pem');
    writeFileSync(path, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    assert.throws(() => loadSigningKey(path), /does not match/);
    assert.throws(() => loadSigningKey(join(directory, 'missing.pem')), /not found/);
  } finally {
    rmSync(directory, removeTreeOptions);
  }
});

test('arguments: rehearsal cannot upload or tag, versions are validated', () => {
  assert.deepEqual(parseArgs([]), {
    version: 'patch',
    allowBranch: false,
    upload: false,
    tag: false,
    rehearsal: false,
  });
  assert.equal(parseArgs(['--version', '0.0.900', '--allow-branch']).version, '0.0.900');
  assert.equal(parseArgs(['--version=1.0.0']).version, '1.0.0');
  assert.throws(() => parseArgs(['--version', 'v1']), /X\.Y\.Z/);
  assert.throws(() => parseArgs(['--rehearsal', '--upload']), /rehearsal/);
  assert.throws(() => parseArgs(['--rehearsal', '--tag']), /rehearsal/);
  assert.throws(() => parseArgs(['--uplaod']), /Unknown/);
});

function fakeRelease() {
  const directory = '/release/mac/arm64';
  const manifest = manifestBytes({ version: '1.2.3', arch: 'arm64', ...archive, releasedAt });
  const signature = Buffer.from(signManifest(manifest, keys.privateKey));
  const plan = uploadPlan({ arch: 'arm64', version: '1.2.3', directory, manifest });
  return { manifest, signature, plan };
}

test('upload puts the archive, then the signatures, then the manifest, with the right headers', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pugport-release-upload-'));
  try {
    const manifest = manifestBytes({ version: '1.2.3', arch: 'arm64', ...archive, releasedAt });
    const signature = Buffer.from(signManifest(manifest, keys.privateKey));
    writeFileSync(join(directory, 'latest.json'), manifest);
    const plan = uploadPlan({ arch: 'arm64', version: '1.2.3', directory, manifest });
    const named = `signatures/${createHash('sha256').update(manifest).digest('hex')}.sig`;
    assert.equal(signatureFile(manifest), named);
    const calls: string[][] = [];
    const fetched: string[] = [];
    const remote: Record<string, Buffer> = {};
    const result = await uploadRelease({
      plan,
      version: '1.2.3',
      arch: 'arm64',
      publicKey,
      log: () => {},
      run: async (command, args) => {
        assert.equal(command, WRANGLER[0]);
        calls.push(args);
        const key = args[args.indexOf('put') + 1].slice(`${BUCKET}/`.length);
        remote[key] = key.endsWith('.zip') ? zipBytes : key.endsWith('.sig') ? signature : manifest;
      },
      download: async (url) => {
        fetched.push(url);
        const bytes = remote[new URL(url).pathname.slice(1)];
        assert.ok(bytes, `downloaded ${url} before it was uploaded`);
        return { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, bytes };
      },
    });
    assert.equal(result.version, '1.2.3');
    const header = (args: string[], name: string) => args[args.indexOf(name) + 1];
    assert.deepEqual(
      calls.map((args) => args[args.indexOf('put') + 1]),
      [
        'pugport-downloads/mac/arm64/PugPort-1.2.3-mac-arm64.zip',
        `pugport-downloads/mac/arm64/${named}`,
        'pugport-downloads/mac/arm64/latest.json.sig',
        'pugport-downloads/mac/arm64/latest.json',
      ],
    );
    assert.equal(header(calls[1], '--file'), join(directory, 'latest.json.sig'), 'both copies are the same file');
    for (const args of calls) {
      assert.deepEqual(args.slice(0, 2), ['-y', 'wrangler@4.162.0']);
      assert.ok(args.includes('--remote'));
    }
    assert.equal(header(calls[0], '--content-type'), 'application/zip');
    assert.match(header(calls[0], '--cache-control'), /max-age=31536000/);
    assert.equal(header(calls[1], '--cache-control'), 'no-cache');
    assert.equal(header(calls[2], '--cache-control'), 'no-cache');
    assert.equal(header(calls[3], '--content-type'), 'application/json');
    assert.equal(header(calls[3], '--cache-control'), 'no-cache');
    assert.ok(fetched.every((url) => url.startsWith('https://download.pugport.com/mac/arm64/')));
    assert.equal(fetched.length, 4);
  } finally {
    rmSync(directory, removeTreeOptions);
  }
});

test('a failed archive upload stops before the manifest is published', async () => {
  const { plan } = fakeRelease();
  const calls: string[] = [];
  await assert.rejects(
    uploadRelease({
      plan,
      version: '1.2.3',
      arch: 'arm64',
      publicKey,
      log: () => {},
      run: async (_command, args) => {
        calls.push(args[args.indexOf('put') + 1]);
        throw new Error('wrangler failed');
      },
      download: async () => assert.fail('nothing should be read back'),
    }),
    /wrangler failed/,
  );
  assert.deepEqual(calls, ['pugport-downloads/mac/arm64/PugPort-1.2.3-mac-arm64.zip']);
});

test('the public read-back must match: a corrupted archive or stale manifest fails', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pugport-release-readback-'));
  try {
    const { manifest, signature } = fakeRelease();
    writeFileSync(join(directory, 'latest.json'), manifest);
    const plan = uploadPlan({ arch: 'arm64', version: '1.2.3', directory, manifest });
    const serve = (overrides: Record<string, Buffer>) => async (url: string) => {
      const name = url.split('/').pop()!;
      const bytes =
        overrides[name] ?? (name.endsWith('.zip') ? zipBytes : name.endsWith('.sig') ? signature : manifest);
      return { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, bytes };
    };
    const base = { plan, version: '1.2.3', arch: 'arm64', publicKey, log: () => {}, run: async () => {} };
    await assert.rejects(
      uploadRelease({ ...base, download: serve({ 'PugPort-1.2.3-mac-arm64.zip': Buffer.from('corrupt') }) }),
      /sha256/,
    );
    const stale = manifestBytes({ version: '1.2.2', arch: 'arm64', ...archive, releasedAt });
    await assert.rejects(uploadRelease({ ...base, download: serve({ 'latest.json': stale }) }), /differs/);
    const other = Buffer.from(signManifest(stale, keys.privateKey));
    await assert.rejects(
      uploadRelease({ ...base, download: serve({ 'latest.json.sig': other }) }),
      /latest\.json\.sig differs/,
    );
    const planned = uploadPlan({ arch: 'arm64', version: '1.2.3', directory, manifest: stale });
    await assert.rejects(uploadRelease({ ...base, plan: planned, download: serve({}) }), /does not match the manifest/);
  } finally {
    rmSync(directory, removeTreeOptions);
  }
});

test('the license inventory version is the only field a bump changes', () => {
  const before = '{\n  "schemaVersion": 1,\n  "projectVersion": "0.0.34",\n  "packages": []\n}\n';
  assert.equal(bumpInventoryVersion(before, '0.0.35'), before.replace('0.0.34', '0.0.35'));
  assert.throws(() => bumpInventoryVersion('{}', '0.0.35'), /projectVersion/);
});

test('Developer ID signing needs both the identity and the notary profile', () => {
  assert.deepEqual(macSigning({}), { mode: 'ad-hoc' });
  assert.deepEqual(macSigning({ PUGPORT_MAC_SIGNING_IDENTITY: ' ', PUGPORT_MAC_NOTARY_PROFILE: '' }), {
    mode: 'ad-hoc',
  });
  const identity = 'Developer ID Application: Example Person (ABCDE12345)';
  assert.deepEqual(macSigning({ PUGPORT_MAC_SIGNING_IDENTITY: identity, PUGPORT_MAC_NOTARY_PROFILE: 'pugport' }), {
    mode: 'developer-id',
    identity,
    notaryProfile: 'pugport',
  });
  const hash = 'A'.repeat(40);
  assert.equal(
    macSigning({ PUGPORT_MAC_SIGNING_IDENTITY: hash, PUGPORT_MAC_NOTARY_PROFILE: 'pugport' }).mode,
    'developer-id',
  );
  assert.throws(() => macSigning({ PUGPORT_MAC_SIGNING_IDENTITY: identity }), /both/);
  assert.throws(() => macSigning({ PUGPORT_MAC_NOTARY_PROFILE: 'pugport' }), /both/);
  assert.throws(
    () => macSigning({ PUGPORT_MAC_SIGNING_IDENTITY: 'Apple Development: x', PUGPORT_MAC_NOTARY_PROFILE: 'p' }),
    /Developer ID Application/,
  );
});

test('the app and its plain helper get PugPort entitlements; Chromium helpers keep their own', () => {
  const app = '/r/PugPort.app';
  const helper = (name: string) => `${app}/Contents/Frameworks/${name}.app`;
  assert.deepEqual(entitlementsFor(app, 'e.plist'), { entitlements: 'e.plist' });
  assert.deepEqual(entitlementsFor(helper('PugPort Helper'), 'e.plist'), { entitlements: 'e.plist' });
  for (const name of ['PugPort Helper (Renderer)', 'PugPort Helper (GPU)', 'PugPort Helper (Plugin)'])
    assert.deepEqual(entitlementsFor(helper(name), 'e.plist'), {});
  const keys = [...readFileSync(ENTITLEMENTS, 'utf8').matchAll(/<key>([^<]+)<\/key>\s*<true\/>/g)].map((m) => m[1]);
  assert.deepEqual(keys, [
    'com.apple.security.cs.allow-jit',
    'com.apple.security.cs.disable-library-validation',
    'com.apple.security.device.audio-input',
    'com.apple.security.automation.apple-events',
  ]);
});

test('only an Accepted notarization and a notarized Gatekeeper verdict pass', () => {
  assert.deepEqual(notaryOutcome('{"id":"abc","status":"Accepted","message":"Processing complete"}'), {
    accepted: true,
    id: 'abc',
    status: 'Accepted',
    message: 'Processing complete',
  });
  const invalid = notaryOutcome('{"id":"abc","status":"Invalid","message":"Processing complete"}');
  assert.equal(invalid.accepted, false);
  assert.equal(invalid.id, 'abc');
  assert.equal(notaryOutcome('Error: HTTP status code: 401').accepted, false);
  const app = '/r/PugPort.app';
  assert.ok(gatekeeperAccepts(`${app}: accepted\nsource=Notarized Developer ID\norigin=Developer ID Application: X`));
  assert.equal(gatekeeperAccepts(`${app}: accepted\nsource=Developer ID\n`), false);
  assert.equal(gatekeeperAccepts(`${app}: rejected\nsource=Unnotarized Developer ID\n`), false);
});

test('notarytool waits for a verdict, but not forever', () => {
  const args = notarySubmitArgs('/tmp/PugPort.zip', 'release');
  assert.deepEqual(args.slice(0, 5), ['notarytool', 'submit', '/tmp/PugPort.zip', '--keychain-profile', 'release']);
  assert.ok(args.includes('--wait'));
  assert.equal(args[args.indexOf('--timeout') + 1], '45m');
  assert.equal(args[args.indexOf('--output-format') + 1], 'json');
});

test('the release archive keeps the bundle and its links but no AppleDouble entry per file', (t) => {
  const args = archiveArgs('/r/PugPort.app', '/r/PugPort.zip');
  assert.deepEqual(args.slice(0, 2), ['-c', '-k']);
  for (const flag of ['--norsrc', '--noextattr', '--noacl', '--keepParent']) assert.ok(args.includes(flag), flag);
  assert.deepEqual(args.slice(-2), ['/r/PugPort.app', '/r/PugPort.zip']);
  if (process.platform !== 'darwin') return;

  const root = mkdtempSync(join(tmpdir(), 'pugport-archive-'));
  t.after(() => rmSync(root, removeTreeOptions));
  const app = join(root, 'PugPort.app');
  mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(join(app, 'Contents', 'MacOS', 'PugPort'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(app, 'Contents', 'Info.plist'), '<plist/>');
  symlinkSync('MacOS/PugPort', join(app, 'Contents', 'Link'));
  execFileSync('/usr/bin/xattr', ['-w', 'com.example.tag', 'x', join(app, 'Contents', 'Info.plist')]);
  const archive = join(root, 'PugPort.zip');
  execFileSync('/usr/bin/ditto', archiveArgs(app, archive));
  const entries = execFileSync('/usr/bin/zipinfo', ['-1', archive], { encoding: 'utf8' }).trim().split('\n');
  assert.ok(entries.includes('PugPort.app/Contents/Info.plist'));
  assert.deepEqual(
    entries.filter((entry) => entry.includes('._') || entry.startsWith('__MACOSX')),
    [],
  );
  const unpacked = join(root, 'unpacked');
  execFileSync('/usr/bin/ditto', ['-x', '-k', archive, unpacked]);
  assert.equal(readlinkSync(join(unpacked, 'PugPort.app', 'Contents', 'Link')), 'MacOS/PugPort');
  assert.equal(statSync(join(unpacked, 'PugPort.app', 'Contents', 'MacOS', 'PugPort')).mode & 0o111, 0o111);
});

test('the updater reads what the upload plan publishes, and a release mid-upload still verifies', async () => {
  const { manifest, signature, plan } = fakeRelease();
  // The release before this one, published the same way.
  const previous = manifestBytes({ version: '1.2.2', arch: 'arm64', ...archive, releasedAt });
  const previousSignature = Buffer.from(signManifest(previous, keys.privateKey));
  const remote: Record<string, Buffer> = {
    'mac/arm64/latest.json': previous,
    'mac/arm64/latest.json.sig': previousSignature,
    [`mac/arm64/${signatureFile(previous)}`]: previousSignature,
  };
  const read = async (currentVersion: string) => {
    const seen: string[] = [];
    const result = await fetchMacManifest(
      { root: 'https://download.pugport.com', arch: 'arm64' },
      {
        currentVersion,
        publicKey,
        fetch: async (input) => {
          const key = new URL(String(input)).pathname.slice(1);
          seen.push(key);
          return remote[key] ? new Response(new Uint8Array(remote[key])) : new Response('', { status: 404 });
        },
      },
    );
    return { version: result.version, seen };
  };
  assert.equal((await read('1.2.1')).version, '1.2.2');
  for (const entry of plan) {
    remote[entry.key] = entry.role === 'archive' ? zipBytes : entry.role === 'manifest' ? manifest : signature;
    // After every single upload the feed verifies: the old manifest with its signature, or the new one with its own.
    const { version, seen } = await read('1.2.1');
    assert.equal(version, entry.role === 'manifest' ? '1.2.3' : '1.2.2', `after ${entry.file}`);
    if (entry.role === 'manifest')
      assert.deepEqual(seen, ['mac/arm64/latest.json', `mac/arm64/${signatureFile(manifest)}`]);
  }
});

test('only a Developer ID build can be uploaded, because the app installs nothing else', () => {
  const options = parseArgs(['--upload']);
  assert.throws(() => checkUploadSigning(options, macSigning({})), /Developer ID/);
  checkUploadSigning(options, { mode: 'developer-id' });
  checkUploadSigning(parseArgs([]), macSigning({}));
  checkUploadSigning(parseArgs(['--rehearsal']), macSigning({}));
});
