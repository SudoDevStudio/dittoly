import { readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { browserRunArgs, stagedDriver } from '../src/sandbox/browser.js';
import { OWNER_PREFIX } from '../src/sandbox/owner.js';
import { BROWSER_DRIVER_SCRIPT } from '../src/paths.js';

/**
 * A browser container mounts the driver and playwright-core from the host. When the server itself runs in a
 * container (compose.server.yml), its own paths do not exist on the host and Docker mounts empty folders instead, so
 * every browser step failed on such a server. They are copied under the temporary directory, which the server's
 * container shares with the host at the same path, as module code already does.
 */
describe('the browser driver as a container can mount it', () => {
  it('is copied under the temporary directory, in a folder of this process', async () => {
    const { driverScript, playwrightDir } = await stagedDriver();
    const dir = path.dirname(driverScript);
    expect(dir.startsWith(realpathSync(tmpdir()) + path.sep)).toBe(true);
    expect(path.basename(dir)).toMatch(new RegExp(`^dty-brw-${OWNER_PREFIX}-`));
    expect(path.dirname(playwrightDir)).toBe(dir);
    // Not the server's own install, which a host's Docker cannot see from inside a container.
    expect(driverScript).not.toBe(BROWSER_DRIVER_SCRIPT);
  });

  it('holds the same driver and the same playwright-core version this server uses', async () => {
    const { driverScript, playwrightDir } = await stagedDriver();
    expect(readFileSync(driverScript, 'utf8')).toBe(readFileSync(BROWSER_DRIVER_SCRIPT, 'utf8'));
    const ours = createRequire(import.meta.url)('playwright-core/package.json') as { version: string };
    const copied = JSON.parse(readFileSync(path.join(playwrightDir, 'package.json'), 'utf8')) as { version: string };
    expect(copied.version).toBe(ours.version);
  });

  it('can be read by the browser container, which runs as another user', async () => {
    const { driverScript } = await stagedDriver();
    expect(statSync(path.dirname(driverScript)).mode & 0o777).toBe(0o755);
    expect(statSync(driverScript).mode & 0o777).toBe(0o644);
  });

  it('is copied once per process, not for every browser session', async () => {
    const first = await stagedDriver();
    const second = await stagedDriver();
    expect(second).toEqual(first);
  });

  it('is what the browser container mounts', async () => {
    const { driverScript, playwrightDir } = await stagedDriver();
    const args = browserRunArgs({ name: 'b', image: 'pw', network: null, driverScript, playwrightDir });
    expect(args).toContain(`${driverScript}:/driver/browser-driver.mjs:ro`);
    expect(args).toContain(`${playwrightDir}:/driver/node_modules/playwright-core:ro`);
  });
});
