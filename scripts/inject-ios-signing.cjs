#!/usr/bin/env node
/**
 * Inject iOS signing settings + write ExportOptions.plist.
 *
 * Called in CI after `tauri ios init` regenerates src-tauri/gen/apple/.
 * Reads team id, profile name, and export method from environment variables
 * so local unsigned dev builds continue to work unchanged.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { applyExportCompliance } = require('./ios-export-compliance.cjs');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const conf = JSON.parse(fs.readFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));

const teamId = process.env.APPLE_TEAM_ID || conf.bundle?.iOS?.developmentTeam;
const method = process.env.IOS_EXPORT_METHOD || 'release-testing';
const signingIdentity = process.env.IOS_SIGNING_IDENTITY || 'Apple Distribution';
const profileName = process.env.IOS_PROFILE_NAME || '';
const bundleId = conf.identifier;

if (!teamId) {
  console.error('APPLE_TEAM_ID env var or tauri.conf.json bundle.iOS.developmentTeam is required');
  process.exit(1);
}

const appleDir = path.join(root, 'src-tauri', 'gen', 'apple');
if (!fs.existsSync(appleDir)) {
  console.error(`${appleDir} not found — run \`tauri ios init\` first`);
  process.exit(1);
}

// Generate an iOS-only entitlement file inside the generated Apple project.
// The committed Entitlements.plist is shared with macOS and must never contain
// aps-environment because Developer ID macOS profiles are not APNs-authorized.
const baseEntitlementsPath = path.join(root, 'src-tauri', 'Entitlements.plist');
const iosEntitlementsName = 'ForwardEmail-iOS.entitlements';
const iosEntitlementsPath = path.join(appleDir, iosEntitlementsName);
const exportMethod = method.toLowerCase();
const forceProduction = process.env.APNS_PRODUCTION === 'true';
const isProduction =
  forceProduction ||
  exportMethod === 'app-store-connect' ||
  exportMethod === 'release-testing' ||
  exportMethod === 'app-store' ||
  exportMethod === 'ad-hoc' ||
  exportMethod === 'enterprise';
const apsEnvironment = isProduction ? 'production' : 'development';

if (!fs.existsSync(baseEntitlementsPath)) {
  console.error(`${baseEntitlementsPath} not found — cannot generate iOS entitlements`);
  process.exit(1);
}

// iOS lists an app under Settings > Apps > Default Apps > Mail only when it
// is signed with com.apple.developer.mail-client. Apple grants that
// entitlement on request (developer.apple.com/contact/request/default-apps)
// and it has to be in the provisioning profile: signing with it before then
// fails the export. So it is added only when IOS_MAIL_CLIENT_ENTITLEMENT is
// "true", which is set once Apple has granted it and the profile in
// IOS_PROVISIONING_PROFILE_BASE64 was made again with it.
const mailClient = process.env.IOS_MAIL_CLIENT_ENTITLEMENT === 'true';
const mailClientEntitlement = mailClient
  ? '\n  <key>com.apple.developer.mail-client</key>\n  <true/>'
  : '';

// Write iOS-only entitlements from scratch. Previously this copied from the
// macOS Entitlements.plist which dragged in macOS-only keys (allow-jit,
// allow-unsigned-executable-memory, network.client) that aren't valid in iOS
// provisioning profiles and cause export/entitlement-mismatch failures.
const iosEntitlements = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>aps-environment</key>
  <string>${apsEnvironment}</string>${mailClientEntitlement}
</dict>
</plist>
`;
fs.writeFileSync(iosEntitlementsPath, iosEntitlements);
console.log(
  `Generated ${iosEntitlementsName} with aps-environment="${apsEnvironment}"${
    mailClient ? ' and com.apple.developer.mail-client' : ''
  }`,
);

// ── 1. Patch project.yml (deployment target + signing settings) ─────────
const projectYmlPath = path.join(appleDir, 'project.yml');
let projYml = fs.readFileSync(projectYmlPath, 'utf8');
let modified = false;

// Xcode 26's iOS 26.4 SDK no longer ships libswiftCompatibility56.a
// (the Swift 5.6 back-deploy shim auto-linked when the deployment
// target is < iOS 15.4, where Swift 5.6 first shipped in the OS).
// 16.0 gives a clean margin above that threshold.
const bumpedYml = projYml.replace(/(\n {2}deploymentTarget:\n {4}iOS: )[\d.]+/, '$116.0');
if (bumpedYml !== projYml) {
  projYml = bumpedYml;
  modified = true;
  console.log('Bumped iOS deployment target to 16.0 in project.yml');
} else if (!/deploymentTarget:\n {4}iOS: 16\.0/.test(projYml)) {
  console.warn('Could not find options.deploymentTarget.iOS in project.yml');
}

if (!projYml.includes('CODE_SIGN_STYLE')) {
  const signingLines = [
    `        CODE_SIGN_STYLE: Manual`,
    `        DEVELOPMENT_TEAM: ${teamId}`,
    `        CODE_SIGN_IDENTITY: "${signingIdentity}"`,
    `        CODE_SIGN_ENTITLEMENTS: "${iosEntitlementsName}"`,
  ];
  if (profileName) {
    signingLines.push(`        PROVISIONING_PROFILE_SPECIFIER: "${profileName}"`);
  }

  // Insert at the top of the iOS target's `settings.base:` block.
  // xcodegen uses 4-space indents for targets and 6-space for settings.
  const replaced = projYml.replace(
    / {4}settings:\n {6}base:\n/,
    (match) => `${match}${signingLines.join('\n')}\n`,
  );
  if (replaced === projYml) {
    console.error('Could not find iOS target settings.base in project.yml');
    process.exit(1);
  }
  projYml = replaced;
  modified = true;
  console.log('Injected signing settings into project.yml');
} else {
  console.log('Signing settings already present in project.yml — updating entitlements only');
}

const entitlementsSetting = `        CODE_SIGN_ENTITLEMENTS: "${iosEntitlementsName}"`;
if (/^\s*CODE_SIGN_ENTITLEMENTS:/m.test(projYml)) {
  const updatedYml = projYml.replace(/^\s*CODE_SIGN_ENTITLEMENTS:.*$/m, entitlementsSetting);
  if (updatedYml !== projYml) {
    projYml = updatedYml;
    modified = true;
  }
} else if (projYml.includes('CODE_SIGN_STYLE')) {
  projYml = projYml.replace(/(^\s*CODE_SIGN_STYLE:.*$)/m, `$1\n${entitlementsSetting}`);
  modified = true;
}

// CRITICAL: xcodegen's target-level `entitlements.path` property overrides
// settings.base CODE_SIGN_ENTITLEMENTS. Tauri generates this pointing to an
// empty .entitlements file, so our aps-environment never reaches the binary.
// Rewrite it to point to our ForwardEmail-iOS.entitlements file.
// `tauri ios build` does not always sign through Xcode's settings: when App
// Store Connect API credentials are in the environment it archives unsigned
// and then signs the binary itself with
// <project>/<scheme>_iOS/<scheme>_iOS.entitlements, the file Tauri generated.
// Keep that file identical to ours so aps-environment survives either path.
const generatedEntitlementsMatch = projYml.match(
  /\bentitlements:\s*\n\s*path:\s*(.+\.entitlements)/m,
);
const generatedEntitlementsRel = generatedEntitlementsMatch?.[1]
  ?.trim()
  .replace(/^["']|["']$/g, '');
if (generatedEntitlementsRel && generatedEntitlementsRel !== iosEntitlementsName) {
  const generatedEntitlementsPath = path.join(appleDir, generatedEntitlementsRel);
  fs.mkdirSync(path.dirname(generatedEntitlementsPath), { recursive: true });
  fs.writeFileSync(generatedEntitlementsPath, iosEntitlements);
  console.log(`Wrote aps-environment into ${generatedEntitlementsRel} as well`);
}
// Same file, found directly, for re-runs where project.yml already points at
// ours and the match above no longer names Tauri's file.
for (const entry of fs.readdirSync(appleDir)) {
  const candidate = path.join(appleDir, entry, `${entry}.entitlements`);
  if (entry.endsWith('_iOS') && fs.existsSync(candidate)) {
    fs.writeFileSync(candidate, iosEntitlements);
  }
}
// xcodegen REWRITES the file named by `entitlements.path` from
// `entitlements.properties` on every `xcodegen generate`, and `properties`
// defaults to an empty dictionary. Pointing `path` at our file without
// `properties` therefore made the xcodegen run below overwrite it with `{}`,
// and Xcode signed the app with no aps-environment (the profile granting it
// does not fail the build). Declare the entitlement in project.yml so every
// regeneration -- this script, inject-ios-scene-delegate.cjs, or tauri --
// writes it.
const entitlementsBlockRegex = /^( *)entitlements:[ \t]*\n(?:\1 +.*\n)*/m;
const entitlementsBlockMatch = projYml.match(entitlementsBlockRegex);
if (entitlementsBlockMatch) {
  const indent = entitlementsBlockMatch[1];
  const entitlementsBlock = [
    `${indent}entitlements:`,
    `${indent}  path: ${iosEntitlementsName}`,
    `${indent}  properties:`,
    `${indent}    aps-environment: ${apsEnvironment}`,
    ...(mailClient ? [`${indent}    com.apple.developer.mail-client: true`] : []),
    '',
  ].join('\n');
  const rewritten = projYml.replace(entitlementsBlockRegex, entitlementsBlock);
  if (rewritten !== projYml) {
    projYml = rewritten;
    modified = true;
    console.log(
      `Set entitlements.path=${iosEntitlementsName} and properties.aps-environment=${apsEnvironment} in project.yml`,
    );
  }
} else {
  console.error('Could not find the iOS target entitlements block in project.yml');
  process.exit(1);
}

if (modified) {
  fs.writeFileSync(projectYmlPath, projYml);
  // Re-run xcodegen so the generated .xcodeproj picks up the new settings.
  // `tauri ios build` never runs it, so without this the app would build
  // without the signing settings and entitlements above.
  try {
    execSync('xcodegen generate', { cwd: appleDir, stdio: 'inherit' });
  } catch {
    console.error('xcodegen generate failed; the signing settings would not reach the build');
    process.exit(1);
  }
}

// The entitlements file Xcode signs with must still carry aps-environment
// after xcodegen has run; fail here rather than ship an app that cannot
// register for push (verify-ios-push-entitlement.sh checks the signed IPA).
const signedEntitlements = fs.existsSync(iosEntitlementsPath)
  ? fs.readFileSync(iosEntitlementsPath, 'utf8')
  : '';
if (
  !new RegExp(`<key>aps-environment</key>\\s*<string>${apsEnvironment}</string>`).test(
    signedEntitlements,
  )
) {
  console.error(
    `${iosEntitlementsName} does not contain aps-environment=${apsEnvironment} after xcodegen`,
  );
  process.exit(1);
}
if (
  mailClient &&
  !/<key>com\.apple\.developer\.mail-client<\/key>\s*<true\s*\/>/.test(signedEntitlements)
) {
  console.error(`${iosEntitlementsName} does not contain mail-client after xcodegen`);
  process.exit(1);
}
console.log(`Verified ${iosEntitlementsName} contains aps-environment=${apsEnvironment}`);

// ── 2. Write ExportOptions.plist ─────────────────────────────────────────
const profileMapping = profileName
  ? `
    <key>provisioningProfiles</key>
    <dict>
        <key>${bundleId}</key>
        <string>${profileName}</string>
    </dict>`
  : '';

const exportOptions = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>method</key>
    <string>${method}</string>
    <key>teamID</key>
    <string>${teamId}</string>
    <key>signingStyle</key>
    <string>manual</string>
    <key>signingCertificate</key>
    <string>${signingIdentity}</string>
    <key>stripSwiftSymbols</key>
    <true/>
    <key>compileBitcode</key>
    <false/>${profileMapping}
</dict>
</plist>
`;
fs.writeFileSync(path.join(appleDir, 'ExportOptions.plist'), exportOptions);
console.log(
  `Wrote ExportOptions.plist (method=${method}, team=${teamId}, identity=${signingIdentity})`,
);

// ── 3. Sync Info.plist version + monotonic build number ──────────────────
// The generated iOS target is named after the Cargo package; fall back to any
// *_iOS target so a rename cannot silently skip the keys written below.
function findInfoPlist() {
  const expected = path.join(appleDir, 'forwardemail-desktop_iOS', 'Info.plist');
  if (fs.existsSync(expected)) return expected;
  for (const entry of fs.readdirSync(appleDir)) {
    const candidate = path.join(appleDir, entry, 'Info.plist');
    if (entry.endsWith('_iOS') && fs.existsSync(candidate)) return candidate;
  }
  return expected;
}
const infoPlistPath = findInfoPlist();
if (fs.existsSync(infoPlistPath)) {
  const [major, minor, patch] = pkg.version.split('.').map(Number);
  // App Store Connect requires CFBundleVersion to be a monotonically
  // increasing integer. Derive from semver the same way Android does.
  const buildNumber = major * 10000 + minor * 100 + patch;
  try {
    execSync(
      `plutil -replace CFBundleShortVersionString -string "${pkg.version}" "${infoPlistPath}"`,
    );
    execSync(`plutil -replace CFBundleVersion -string "${buildNumber}" "${infoPlistPath}"`);
    console.log(
      `Synced Info.plist: CFBundleShortVersionString=${pkg.version}, CFBundleVersion=${buildNumber}`,
    );
  } catch {
    let plist = fs.readFileSync(infoPlistPath, 'utf8');
    plist = plist.replace(
      /(<key>CFBundleShortVersionString<\/key>\s*<string>)[^<]*(<\/string>)/,
      `$1${pkg.version}$2`,
    );
    plist = plist.replace(
      /(<key>CFBundleVersion<\/key>\s*<string>)[^<]*(<\/string>)/,
      `$1${buildNumber}$2`,
    );
    fs.writeFileSync(infoPlistPath, plist);
    console.log(`Synced Info.plist via regex fallback (versionCode=${buildNumber})`);
  }
}

// ── 3b. Inject App Store compliance keys into Info.plist ─────────────────────
// Export compliance: the app ships standard encryption beyond the system's own
// and is not offered in France, so ITSAppUsesNonExemptEncryption is false and
// App Store Connect skips the per-build "Missing Compliance" prompt. Setting
// IOS_ENCRYPTION_COMPLIANCE_CODE (after Apple approves a French encryption
// declaration) makes it true and adds ITSEncryptionExportComplianceCode. See
// scripts/ios-export-compliance.cjs; src-tauri/Info.ios.plist must not set them.
// NSPhotoLibraryUsageDescription is required because the app presents an image
// picker for attachments / avatars (<input type="file" accept="image/*">).
if (fs.existsSync(infoPlistPath)) {
  const compliance = applyExportCompliance(infoPlistPath);
  console.log(
    compliance.code
      ? `Set ITSAppUsesNonExemptEncryption=true with ITSEncryptionExportComplianceCode=${compliance.code}`
      : 'Set ITSAppUsesNonExemptEncryption=false',
  );

  // Same wording as src-tauri/Info.ios.plist. Two different strings used to
  // ship depending on whether this script ran, so simulator and device builds
  // showed different prompts.
  const photoUsage =
    'Forward Email uses your photo library so you can attach photos to emails and set profile pictures.';
  try {
    execSync(
      `plutil -replace NSPhotoLibraryUsageDescription -string "${photoUsage}" "${infoPlistPath}"`,
    );
    console.log('Injected NSPhotoLibraryUsageDescription');
  } catch {
    // Regex fallback (no plutil): insert the key before the final </dict>
    // only if it isn't already present.
    let plist = fs.readFileSync(infoPlistPath, 'utf8');
    if (!/<key>NSPhotoLibraryUsageDescription<\/key>/.test(plist)) {
      plist = plist.replace(
        /<\/dict>(\s*<\/plist>\s*)$/m,
        `  <key>NSPhotoLibraryUsageDescription</key>\n  <string>${photoUsage}</string>\n</dict>$1`,
      );
    }
    fs.writeFileSync(infoPlistPath, plist);
    console.log('Injected NSPhotoLibraryUsageDescription via regex fallback');
  }
} else if (method === 'app-store-connect') {
  // Without the generated Info.plist the upload has no export-compliance keys.
  console.error(`No generated Info.plist under ${appleDir}; run tauri ios init first`);
  process.exit(1);
}

// APNs authorization is now isolated to ForwardEmail-iOS.entitlements in the
// generated Apple project; the shared macOS entitlement file remains unchanged.
