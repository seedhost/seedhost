// What the Windows and Linux packages leave out of resources/app. Kept in one place so both builds match.
export const PACKAGE_IGNORE = [
  /(?:^|\/)[^/]*\.env(?:\.[^/]*)?$/i,
  /^\/\.git(?:\/|$)/,
  /^\/\.github(?:\/|$)/,
  /^\/\.test-data(?:\/|$)/,
  /^\/packaging(?:\/|$)/,
  // The Minecraft mod is published on its own.
  /^\/minecraft-mod(?:\/|$)/,
  /^\/release(?:\/|$)/,
  /^\/SeedHost-win32-x64(?:\/|$)/i,
  /^\/tests(?:\/|$)/,
  /^\/src(?:\/|$)/,
  /^\/tools(?:\/|$)/,
  /^\/dist\/(?:tests|tools)(?:\/|$)/,
  // Packaging reads the filesystem, not git. Keep private work notes out of both desktop builds.
  /^\/(?!README\.md$|CHANGELOG\.md$|SECURITY\.md$|LICENSE\.md$|NOTICE\.md$)[^/]+\.md$/i,
  // Developer material: the app never reads these at runtime (in-app help links to GitHub).
  /^\/docs(?:\/|$)/,
  /^\/tsconfig\.json$/,
  // Source maps of the compiled app.
  /^\/dist\/.*\.map$/,
];

/** Paths that must not appear in a package (relative to resources/app). */
export const PACKAGE_MUST_NOT_CONTAIN = [
  '.env', '.premium.test.env', '.premium.live.env', 'premium.env',
  '.test-data', 'identity.json', 'state.json', 'node_modules/playwright', 'node_modules/electron',
  'docs', 'minecraft-mod', 'tsconfig.json', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md', 'dist/apps/desktop/main.js.map',
];
