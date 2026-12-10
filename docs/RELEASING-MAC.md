# Mac releases

Mac releases are Apple Silicon (arm64) desktop builds made by `scripts/release-mac.mjs` on a Mac. There is no DMG; a
release ships an app bundle plus a signed update feed.

## What the release script builds

`npm run release:mac` builds, signs, zips and signs the update manifest for one Mac release, and uploads only with
`--upload`. It signs with a Developer ID and notarizes when [Developer ID signing](#developer-id-signing) is configured,
and ad-hoc otherwise.

1. Requires a Mac, an architecture of `arm64` or `x64`, a clean working tree, a release from the default branch (or with
   `--allow-branch`), a signing key that loads, [optional runtime pins](OPTIONAL-RUNTIMES.md) that match
   `node_modules`, and `npm run typecheck` before anything changes. With Developer ID
   signing configured, it also requires the signing identity in the keychain and a notarytool profile that works.
2. Bumps the version, then runs the build and desktop packaging.
3. Produces the app at `release/PugPort-darwin-<arch>/PugPort.app` for the building Mac's architecture; Apple Silicon
   builds use `arm64`, Intel builds use `x64`. The Mac package leaves out what nothing loads at run time (`packageIgnore`
   in `scripts/package-policy.mjs`): source maps, type declarations, TypeScript sources only those maps refer to, the
   code of packages Vite already compiled into the interface (their licences stay), ONNX Runtime's duplicate
   full-version library, other platforms' terminal and clipboard binaries, interface builds the packaged backend
   cannot serve, and what dependencies carry for their developers (Markdown, the test and documentation folders at a
   package's root, C/C++ sources and TypeScript sources; licence and attribution texts and the whole Pi package
   stay). Chromium's own strings ship in
   English, both Chineses and French, the interface's languages; every other locale's `locale.pak` links to the English one,
   while the app bundle's locale folders, which set the interface language, stay. Packaging stops if a native addon
   links a library the package lacks. ONNX Runtime, sherpa-onnx and OpenCV are left out: the app downloads them on
   first use ([optional runtimes](OPTIONAL-RUNTIMES.md)). Windows packages follow the same rules.
4. Signs the app:
   - with Developer ID signing configured, signs every binary from the inside out with `@electron/osx-sign`, the
     hardened runtime and a secure timestamp. It then submits the app to Apple's notary service and waits, staples the
     ticket to the app, and requires `spctl` to report `source=Notarized Developer ID`. A rejected submission prints
     Apple's log and stops the release;
   - otherwise, ad-hoc signs it with `codesign --force --deep --sign -` and verifies it with
     `codesign --verify --deep --strict`. macOS then blocks the first launch of a downloaded copy, and the in-app
     updater refuses it, so an ad-hoc build is for local testing: `--upload` stops before anything is built.
5. Archives the bundle with `ditto -c -k --norsrc --noextattr --noacl --keepParent` into
   `release/mac/<arch>/PugPort-<version>-mac-<arch>.zip`: links and permissions stay, while extended attributes (the
   provenance tag on every file, and on a Developer ID build also `com.apple.cs.*` on some files) would each add an
   AppleDouble entry and are not needed by the bundle's signatures. The unpacked copy must pass
   `codesign --verify --deep --strict` (and, when Developer ID signed, `stapler validate` and Gatekeeper) before
   anything is written.
6. Writes `release/mac/<arch>/latest.json` (which contains the version, the archive URL, its sha256 and its size) and
   `latest.json.sig`, the Ed25519 detached signature over the exact `latest.json` bytes, and verifies both against the
   release public key in `src/shared/app-update.ts`. A release uploads the archive, then the signature as
   `signatures/<sha256 of latest.json>.sig`, then `latest.json.sig`, and publishes the manifest last. The app reads the
   signature named after the manifest it just read, so the switch to a new release is the single write of
   `latest.json`; `latest.json.sig` remains for app versions that read only that name.
7. Builds this Mac's [optional runtime](OPTIONAL-RUNTIMES.md) archives into `release/runtimes/darwin-<arch>/`, checks
   each against the pin the app ships and that every native library in it finds what it links. With `--upload` they go
   up before the release commit and tag, so a failure leaves the version unchanged: Wrangler asks the bucket whether
   each one exists, a missing one is uploaded to `runtimes/<runtime>/<version>/<sha256>.tar.gz` with immutable cache
   headers, and every one is read back through the public domain and checked (see
   [optional runtimes](OPTIONAL-RUNTIMES.md#releases)).

The signing key comes from `PUGPORT_UPDATE_SIGNING_KEY` or defaults to
`~/.pugport-release/update-signing-key.pem`; it must be an Ed25519 private key that derives the public key the app
trusts.

The script warns while building when the archive is above the 300 MiB Wrangler upload limit, and refuses the upload
(`--upload`) above it; it refuses to run outside a Mac.

## Developer ID signing

Set both variables in the shell that runs the release; with neither, the build is ad-hoc signed, and setting only one
is an error:

- `PUGPORT_MAC_SIGNING_IDENTITY`: the `Developer ID Application: <name> (<team ID>)` certificate name, or its SHA-1;
- `PUGPORT_MAC_NOTARY_PROFILE`: a keychain profile saved with `xcrun notarytool store-credentials`.

One-time setup on the release Mac:

1. The Apple Developer Program account holder creates a Developer ID Application certificate (Xcode → Settings →
   Accounts → Manage Certificates, or the Certificates page of the developer account), so its private key stays in this
   Mac's login keychain. Keep an encrypted export of the certificate and key somewhere safe.
2. Create an App Store Connect API key of the Team type and store it for notarytool:
   `xcrun notarytool store-credentials <profile> --key <AuthKey.p8> --key-id <key ID> --issuer <issuer ID>`. The `.p8`
   file can be downloaded only once.
3. Check both with `security find-identity -v -p codesigning` and `xcrun notarytool history --keychain-profile <profile>`.

[`scripts/mac-entitlements.plist`](../scripts/mac-entitlements.plist) holds the hardened-runtime entitlements for the app
and its plain helper; the Renderer, GPU and Plugin helpers keep `@electron/osx-sign`'s defaults:

- `com.apple.security.cs.allow-jit` for V8;
- `com.apple.security.cs.disable-library-validation`, because PugPort also runs as Node (`ELECTRON_RUN_AS_NODE`) for
  agents, extensions and installers, which can load native modules that another team signed or nobody signed;
- `com.apple.security.device.audio-input` for voice messages;
- `com.apple.security.automation.apple-events`, with `NSAppleEventsUsageDescription` in the app's Info.plist, because
  the hardened runtime otherwise refuses Apple Events that agents and terminals inside PugPort send (for example
  `osascript -e 'tell application …'`). Ad-hoc builds had no such limit.

The first update from an ad-hoc build to a Developer ID build changes the app's signing identity, so a signed-in user
may be asked once more for the PugPort Safe Storage keychain item (Always Allow keeps it from asking again), and macOS
asks again for microphone and folder access granted to the ad-hoc build. Later Developer ID updates keep the same
identity.

Keep the Mac unlocked while a release notarizes: notarytool cannot read its keychain profile while the screen is locked,
and the submission then fails with "No Keychain password item found". After the zip is made, the release unpacks it and
checks that copy again with `codesign`, `stapler validate` and `spctl`.

## Local build

`npm run package:desktop` after a successful build produces an unsigned local validation bundle; see
[Mac setup](MAC-PORT.md).

## Update path

The installed app reads the release feed at `https://download.pugport.com` (`mac/<arch>/latest.json` plus its
signature), verifies the Ed25519 signature over the manifest bytes, then downloads the archive and verifies its sha256,
and installs only a strictly newer version. The user sees the offered update; installing makes the app quit normally
(running work asks first) and swap the bundle before it restarts.

The unpacked app must also meet PugPort's designated requirement (`MAC_UPDATE_REQUIREMENT`: identifier
`com.pugport.desktop`, Apple's Developer ID chain, team `5WYA8DGB7J`), so every Mac would refuse an ad-hoc signed
update: the script builds ad-hoc releases but refuses `--upload` for them.

A downloaded update that was not installed stays in `<data>/updates/staging` with its archive and the signed manifest
it was verified against. At the next launch it is offered again only if the feed still publishes that version (a
newer or withdrawn release discards it; an unreachable feed keeps it), the archive still matches the signed sha256,
and the app unpacked from it again passes the same bundle checks. The download needs about four times the archive
size free, and the swap needs the new app's size free beside the current one; free space counts what macOS can purge
("available for important usage"). The app says so instead of quitting when there is not enough room. If the swap
fails after the app quit, the installer reopens the current app and writes the version to
`<data>/updates/install-failed` (details in `install.log`). The next launch shows that error with the download link
and a retry button; nothing retries on its own, and a newer release is offered as usual. A failed check is retried
after 5 minutes, then 10, 20 and so on, never later than the normal interval.

Apple Silicon is the supported Mac update path; no Intel desktop acceptance has been performed. See
[platform status](PLATFORMS.md) for the current support scope.
