# Optional runtimes

Three large native runtimes serve only a few features. Release packages leave them out, and the app downloads each one
the first time a feature needs it:

| Runtime                                        | Packages                                                       | Used by                                                                 | Download (macOS arm64 / Windows x64) |
| ---------------------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------ |
| [ONNX Runtime](https://onnxruntime.ai)         | `onnxruntime-node`, `onnxruntime-common`                       | Image search (picture content, descriptions, text in pictures), memory search by meaning | about 12.8 MB / 29.0 MB              |
| [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) | `sherpa-onnx-node` and its platform package               | Speech recognition: video transcription and Mods' voice input           | about 9.7 MB / 8.7 MB                |
| [OpenCV](https://opencv.org)                   | `@techstark/opencv-js`                                         | Finding the original of a partial screenshot; straightening text lines for reading | about 3.5 MB / 3.5 MB                |

Everything else works without them. The definitions are in
[`scripts/optional-runtimes.mjs`](../scripts/optional-runtimes.mjs); the app side is
[`src/server/optional-runtimes.ts`](../src/server/optional-runtimes.ts).

## What the app does

- **Where from.** Only from PugPort's own download host, the same `pugport-downloads` R2 bucket the updater uses:
  `https://download.pugport.com/runtimes/<runtime>/<version>/<sha256>.tar.gz`. Nothing comes from a third-party CDN at
  run time. The name carries the pin, so a published archive never changes and every app version keeps finding its own.
- **Verified before use.** The app ships the pins in
  [`scripts/optional-runtime-pins.json`](../scripts/optional-runtime-pins.json): for each runtime and platform, the
  SHA-256 and size of the uncompressed tar. The download goes to a `.part` file; the app unpacks the gzip into memory
  (never past the pinned size), checks the size and SHA-256, and only then reads the tar's entries (regular files with
  safe relative paths, nothing else). The files go into a staging folder that is renamed into place in one step, so a
  partial or unverified download is never loaded. On Windows the rename is retried for a few seconds while antivirus
  software scans the new DLLs.
- **Where to.** `<runtime folder>/engines/<runtime>/<version>-<platform>-<arch>-<hash>/`, next to the downloaded
  models (`~/Library/Application Support/PugPort/runtime` on a Mac, `%LOCALAPPDATA%\PugPort\runtime` on Windows). The
  app loads the package from that folder by absolute path, never from anywhere a search might wander to. The folder's
  record lists every file with its size; a folder missing a file or holding one of another size (an antivirus
  quarantine, a disk cleaner) is not ready, and the next use downloads it again. A copy that is complete but will not load gets one repair per pinned version: its record goes and the next use downloads it again. If the fresh copy will not load either, the cause is not the files (an AppLocker or WDAC rule, a missing system library): the folder stays, Settings › Components shows the load error with a retry, and nothing downloads again on its own until a person retries there or reinstalls the component. A check of a complete folder's files is trusted for two seconds while its record is unchanged.
- **First use.** Installing a component downloads its runtimes first (the installation shows "正在下载 … 运行库" with
  the bytes so far). A feature that needs a runtime that is not there yet, for example after an update, starts the
  download itself and waits for it; Settings › Components shows the size before the download, its progress while it
  runs, and the error with a retry button if it fails.
- **Shared downloads.** Callers in one process share a promise; threads and processes (the image search worker, the
  local memory command) share a lock file next to the runtime, and the one downloading writes its progress there for the
  others and for the interface. A lock whose holder stops touching it for 30 seconds, or whose process has exited, is
  taken over. A holder that lost its lock that way leaves the new holder's lock alone, and if the other download has
  finished meanwhile it reports success.
- **Failures.** Offline, a server error, a checksum mismatch or a full disk each give one plain message that names the
  cause, and leave nothing behind. A download may take as long as a slow link needs; one that receives nothing for 60
  seconds is given up. A person can retry at once; a feature that runs on its own does not try again for two minutes.
  Features degrade rather than stop: image search still finds copies and near-identical pictures and says what it
  skipped, memory search falls back to words, and media comparison keeps a candidate for a person to check.
- **Updates and uninstalling.** An app version whose pin changes looks for a new folder, downloads it on first use and
  removes the versions earlier apps pinned (one Windows still has loaded stays until the next time). Uninstalling a
  component removes the runtimes no other installed component needs (OpenCV goes with image search, so the next
  screenshot comparison downloads it again).
- **Development and offline packages.** A checkout, and a package made with `--with-local-components`, carry the
  runtimes in `node_modules`; the app uses those first and never downloads.

## Releases

`npm run release:mac` and `npm run release:win` check the pins against `node_modules` before anything else, build this
platform's archives into `release/runtimes/<platform>-<arch>/` and check each one against its pin. With `--upload` they
publish the runtimes before the app:

- Whether an archive is already there comes from the bucket itself (Wrangler's `r2 object get` on a Mac, S3
  `HeadObject` on Windows), never from the public URL. `download.pugport.com` caches a 404 at the edge for several
  minutes, and a `no-cache` request header does not bypass it, so a probe before the upload would make the check after
  it fail.
- A missing archive is uploaded with immutable cache headers; one that exists is never replaced.
- Every archive is then read back through the public domain and checked against its pin: first a URL with a query
  nobody else has asked for, which never meets a cached answer, then the plain URL clients use. Each is retried for up
  to ten minutes while it is still on its way.
- On a Mac this happens before the release commit and tag, so a failure leaves the version where it was. On Windows a
  runtime that does not check out stops the upload with its own message, which names only public URLs and keys.

### When a published runtime fails its check

A key carries the SHA-256 of the archive it holds, so a public copy that does not match its pin was replaced or
damaged; the release stops rather than publish an app that would refuse it. Check it by hand with
`curl -s <url> | gunzip | shasum -a 256` against the pin in `scripts/optional-runtime-pins.json`. If the public copy is
wrong, the owner deletes that one object from the bucket and purges its URL from the Cloudflare cache, then runs the
release again: the archive is uploaded anew and checked. Never upload a different archive under the same key, and
never edit a pin to match a public copy.

Packaging refuses stale pins too. After a dependency update that changes one of these packages, run
`npm run runtimes:pin` and commit `scripts/optional-runtime-pins.json`. It recomputes every platform's pin: this
platform from `node_modules`, the others from the npm registry tarballs `package-lock.json` pins (checked against their
integrity). A pin depends only on the packages, the licence texts PugPort keeps for them and the archive layout, so any
machine computes the same value; CI recomputes the pin for its own platform on every run.

## Licences

Each archive carries its packages' own licence files, the licence texts PugPort keeps for packages that do not include
one (`licenses/` and [`docs/DEPENDENCY-LICENSES.json`](DEPENDENCY-LICENSES.json)), and a `NOTICE.txt` that lists the
packages, their versions and licences. Native libraries a package carries under their own terms are listed there too,
with their texts: the Windows ONNX Runtime archive holds Microsoft DirectML 1.15.4 (`DirectML.dll`, Microsoft
Software License Terms, [`licenses/directml-1.15.4/`](../licenses/directml-1.15.4/)) and the DirectX Shader Compiler
1.8.2502 (`dxcompiler.dll`, NCSA/LLVM, [`licenses/dxc-1.8.2502/`](../licenses/dxc-1.8.2502/)). PugPort uses ONNX
Runtime's CPU and DirectML providers only; `dxcompiler.dll` serves its WebGPU provider and stays as ONNX Runtime
publishes it. [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) says which components are downloaded rather than
shipped.
