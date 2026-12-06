import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { type TestFn, extractText, extractID } from './helpers.js';
import { UptimeKumaClient } from '../../src/uptime-kuma-client.js';

/**
 * Integration tests for maintenance window operations.
 * Covers: listMaintenanceWindows, createMaintenanceWindow, updateMaintenanceWindow,
 *         setMaintenanceWindowActive, deleteMaintenanceWindow
 *
 * Issue coverage:
 * - #37: dateRange allows null in recurring maintenance windows
 * - #161: monitor maintenance flag stays current as windows change and end
 */

async function listWindows(client: Client): Promise<any[]> {
  const result = (await client.callTool({
    name: 'listMaintenanceWindows',
    arguments: { limit: 100_000 },
  })) as CallToolResult;
  const parsed = JSON.parse(extractText(result, 'listMaintenanceWindows'));
  // May be wrapped in { maintenanceWindows: [...] } or be a direct array
  const windows = Array.isArray(parsed) ? parsed : parsed.maintenanceWindows;
  if (!Array.isArray(windows)) throw new Error('Expected array of maintenance windows');
  return windows;
}

async function findWindow(client: Client, maintenanceID: number): Promise<any> {
  const found = (await listWindows(client)).find((w) => w.id === maintenanceID);
  if (!found) throw new Error(`Maintenance window ${maintenanceID} not in listing`);
  return found;
}

/** Deletes a window and fails loudly if that did not work, so a test cannot leak one. */
async function deleteWindow(client: Client, maintenanceID: number): Promise<void> {
  const result = (await client.callTool({
    name: 'deleteMaintenanceWindow',
    arguments: { maintenanceID },
  })) as CallToolResult;
  extractText(result, 'deleteMaintenanceWindow');
}

async function createPushMonitor(client: Client, name: string): Promise<number> {
  const result = (await client.callTool({
    name: 'createMonitor',
    arguments: { name, type: 'push', interval: 60 },
  })) as CallToolResult;
  return extractID(result, 'createMonitor', 'monitorID');
}

/**
 * A monitor's `maintenance` flag as getMonitorSummary, its maintenance filter and getMonitor
 * report it. Throws when they disagree, since all three read the same cache.
 */
async function maintenanceFlag(client: Client, monitorID: number): Promise<boolean> {
  const summary = JSON.parse(
    extractText(
      (await client.callTool({ name: 'getMonitorSummary', arguments: {} })) as CallToolResult,
      'getMonitorSummary'
    )
  );
  const summaries: any[] = Array.isArray(summary) ? summary : summary.summaries;
  const fromSummary = summaries.find((s) => s.id === monitorID)?.maintenance === true;

  const filtered = JSON.parse(
    extractText(
      (await client.callTool({ name: 'getMonitorSummary', arguments: { maintenance: true } })) as CallToolResult,
      'getMonitorSummary'
    )
  );
  const inFilter = (Array.isArray(filtered) ? filtered : filtered.summaries).some((s: any) => s.id === monitorID);

  const monitor = JSON.parse(
    extractText(
      (await client.callTool({
        name: 'getMonitor',
        arguments: { monitorID, fields: 'maintenance' },
      })) as CallToolResult,
      'getMonitor'
    )
  );
  const fromGetMonitor = (monitor.monitor ?? monitor).maintenance === true;

  if (fromSummary !== inFilter || fromSummary !== fromGetMonitor) {
    throw new Error(
      `Monitor ${monitorID} maintenance disagrees: summary ${fromSummary}, filter ${inFilter}, getMonitor ${fromGetMonitor}`
    );
  }
  return fromSummary;
}

async function expectMaintenanceFlag(client: Client, monitorID: number, wanted: boolean, after: string) {
  const actual = await maintenanceFlag(client, monitorID);
  if (actual !== wanted) {
    throw new Error(`After ${after}, monitor ${monitorID} reports maintenance: ${actual}, expected ${wanted}`);
  }
}

/** "YYYY-MM-DDTHH:mm:ss" in UTC, the local-time form dateRange takes, for a window in UTC. */
const utcWallTime = (ms: number) => new Date(ms).toISOString().slice(0, 19);

const sameIDs = (a: number[], b: number[]) =>
  JSON.stringify([...a].sort((x, y) => x - y)) === JSON.stringify([...b].sort((x, y) => x - y));

export const maintenanceTests: Array<{ name: string; fn: TestFn }> = [
  {
    name: 'listMaintenanceWindows returns array',
    fn: async ({ client }) => {
      const windows = await listWindows(client);
      console.log(`  ✓ listMaintenanceWindows: ${windows.length} windows`);
    },
  },
  {
    name: 'createMaintenanceWindow → listMaintenanceWindows → deleteMaintenanceWindow lifecycle',
    fn: async ({ client }) => {
      // Create a single-strategy maintenance window (description is required by Kuma DB)
      const startDate = new Date(Date.now() + 86400000).toISOString();
      const endDate = new Date(Date.now() + 90000000).toISOString();
      const createResult = (await client.callTool({
        name: 'createMaintenanceWindow',
        arguments: {
          title: 'Integration Test - Single Window',
          description: 'Test maintenance window for integration tests',
          strategy: 'single',
          dateRange: [startDate, endDate],
          timeRange: [
            { hours: 0, minutes: 0 },
            { hours: 23, minutes: 59 },
          ],
          active: true,
        },
      })) as CallToolResult;
      const maintenanceID = extractID(createResult, 'createMaintenanceWindow', 'maintenanceID');

      try {
        const found = await findWindow(client, maintenanceID);
        if (found.title !== 'Integration Test - Single Window') throw new Error(`Unexpected title ${found.title}`);
        console.log(`  ✓ createMaintenanceWindow lifecycle: ID ${maintenanceID}`);
      } finally {
        await deleteWindow(client, maintenanceID);
        console.log(`  ✓ deleteMaintenanceWindow: cleaned up ID ${maintenanceID}`);
      }

      if ((await listWindows(client)).some((w) => w.id === maintenanceID)) {
        throw new Error(`Maintenance window ${maintenanceID} still listed after deleteMaintenanceWindow`);
      }
    },
  },
  {
    name: '#37: recurring-interval maintenance with dateRange [null] does not error',
    fn: async ({ client }) => {
      // Create a recurring-interval maintenance window
      // Uptime Kuma returns dateRange: [null] for these
      const createResult = (await client.callTool({
        name: 'createMaintenanceWindow',
        arguments: {
          title: 'Integration Test - Issue 37 Recurring',
          description: 'Test recurring maintenance for issue 37',
          strategy: 'recurring-interval',
          intervalDay: 1,
          dateRange: [
            new Date(Date.now() - 86400000).toISOString(),
            new Date(Date.now() + 86400000 * 365).toISOString(),
          ],
          timeRange: [
            { hours: 3, minutes: 0 },
            { hours: 4, minutes: 0 },
          ],
          active: true,
        },
      })) as CallToolResult;
      const maintenanceID = extractID(createResult, 'createMaintenanceWindow', 'maintenanceID');

      try {
        // The critical test: listMaintenanceWindows must handle dateRange: [null]
        // without a schema validation error (-32602)
        const recurring = await findWindow(client, maintenanceID);

        // dateRange should be [null] or similar — the key thing is no error was thrown
        console.log(
          `  ✓ #37: recurring maintenance listed successfully (dateRange: ${JSON.stringify(recurring.dateRange)})`
        );
      } finally {
        await deleteWindow(client, maintenanceID);
      }
    },
  },
  {
    name: 'manual window with only title and strategy is created (no dateRange, no active)',
    fn: async ({ client }) => {
      // Before the defaults in toKumaMaintenance this failed in Uptime Kuma with
      // "Cannot read properties of undefined (reading '0')", and without dateRange but with
      // active it failed on "NOT NULL constraint failed: maintenance.active".
      const createResult = (await client.callTool({
        name: 'createMaintenanceWindow',
        arguments: { title: 'Integration Test - Manual Minimal', strategy: 'manual' },
      })) as CallToolResult;
      const maintenanceID = extractID(createResult, 'createMaintenanceWindow', 'maintenanceID');

      try {
        const found = await findWindow(client, maintenanceID);
        if (found.active !== true) throw new Error(`Expected active: true by default, got ${found.active}`);
        console.log(`  ✓ manual window created with defaults: ID ${maintenanceID}`);
      } finally {
        await deleteWindow(client, maintenanceID);
      }
    },
  },
  {
    name: 'timezone is stored, not silently replaced by the server timezone',
    fn: async ({ client }) => {
      const createResult = (await client.callTool({
        name: 'createMaintenanceWindow',
        arguments: {
          title: 'Integration Test - Timezone',
          strategy: 'single',
          timezone: 'UTC',
          dateRange: ['2030-01-05T10:00', '2030-01-05T12:00'],
        },
      })) as CallToolResult;
      const maintenanceID = extractID(createResult, 'createMaintenanceWindow', 'maintenanceID');

      try {
        const found = await findWindow(client, maintenanceID);
        if (found.timezoneOption !== 'UTC') {
          throw new Error(`Expected timezoneOption "UTC", got ${JSON.stringify(found.timezoneOption)}`);
        }
        console.log(`  ✓ timezone stored as ${found.timezoneOption}`);
      } finally {
        await deleteWindow(client, maintenanceID);
      }
    },
  },
  {
    name: 'monitorIDs: create with monitors → update fields and monitors → pause → resume → delete',
    fn: async ({ client }) => {
      const monitorA = await createPushMonitor(client, 'Integration Test - Maint A');
      const monitorB = await createPushMonitor(client, 'Integration Test - Maint B');
      const monitorC = await createPushMonitor(client, 'Integration Test - Maint C');
      let maintenanceID: number | undefined;

      try {
        // Create covering A and B
        const createResult = (await client.callTool({
          name: 'createMaintenanceWindow',
          arguments: {
            title: 'Integration Test - With Monitors',
            strategy: 'manual',
            active: false,
            monitorIDs: [monitorA, monitorB],
          },
        })) as CallToolResult;
        maintenanceID = extractID(createResult, 'createMaintenanceWindow', 'maintenanceID');
        extractText(createResult, 'createMaintenanceWindow');

        let found = await findWindow(client, maintenanceID);
        if (!sameIDs(found.monitorIDs, [monitorA, monitorB])) {
          throw new Error(`Expected monitors [${monitorA}, ${monitorB}], got ${JSON.stringify(found.monitorIDs)}`);
        }
        console.log(`  ✓ createMaintenanceWindow with monitorIDs: ${JSON.stringify(found.monitorIDs)}`);

        // Update a field and swap B for C in one call
        const updateResult = (await client.callTool({
          name: 'updateMaintenanceWindow',
          arguments: {
            maintenanceID,
            title: 'Integration Test - With Monitors (edited)',
            monitorIDs: [monitorA, monitorC],
          },
        })) as CallToolResult;
        extractText(updateResult, 'updateMaintenanceWindow');

        found = await findWindow(client, maintenanceID);
        if (found.title !== 'Integration Test - With Monitors (edited)')
          throw new Error(`Title not updated: ${found.title}`);
        if (found.strategy !== 'manual') throw new Error(`Strategy changed unexpectedly: ${found.strategy}`);
        if (found.active !== false)
          throw new Error(`active changed by an update that did not ask for it: ${found.active}`);
        if (!sameIDs(found.monitorIDs, [monitorA, monitorC])) {
          throw new Error(`Expected monitors [${monitorA}, ${monitorC}], got ${JSON.stringify(found.monitorIDs)}`);
        }
        console.log('  ✓ updateMaintenanceWindow: title and monitor list replaced, other fields kept');

        // Resume (start the manual window), then pause it again
        const resumeResult = (await client.callTool({
          name: 'setMaintenanceWindowActive',
          arguments: { maintenanceID, active: true },
        })) as CallToolResult;
        extractText(resumeResult, 'setMaintenanceWindowActive');
        if ((await findWindow(client, maintenanceID)).active !== true)
          throw new Error('Window not active after setMaintenanceWindowActive { active: true }');

        const pauseResult = (await client.callTool({
          name: 'setMaintenanceWindowActive',
          arguments: { maintenanceID, active: false },
        })) as CallToolResult;
        extractText(pauseResult, 'setMaintenanceWindowActive');
        if ((await findWindow(client, maintenanceID)).active !== false)
          throw new Error('Window still active after setMaintenanceWindowActive { active: false }');
        console.log('  ✓ setMaintenanceWindowActive on / off');

        // Detach everything
        const detachResult = (await client.callTool({
          name: 'updateMaintenanceWindow',
          arguments: { maintenanceID, monitorIDs: [] },
        })) as CallToolResult;
        extractText(detachResult, 'updateMaintenanceWindow');
        // Read results leave an empty list out.
        if (((await findWindow(client, maintenanceID)).monitorIDs ?? []).length !== 0)
          throw new Error('monitorIDs: [] did not detach');
        console.log('  ✓ updateMaintenanceWindow monitorIDs: [] detaches all');
      } finally {
        if (maintenanceID !== undefined) await deleteWindow(client, maintenanceID);
        for (const monitorID of [monitorA, monitorB, monitorC]) {
          await client.callTool({ name: 'deleteMonitor', arguments: { monitorID } });
        }
      }
    },
  },
  // #161: Uptime Kuma computes a monitor's `maintenance` flag only when it builds the monitor
  // list, and does not send that list when a window starts, ends or changes. These tests must
  // not log in to Kuma a second time while they run: every login of the same user sends the
  // MCP a fresh list, which hides the bug.
  {
    name: '#161: monitor maintenance flag follows create, pause, resume, monitor changes and delete',
    fn: async ({ client }) => {
      const monitorID = await createPushMonitor(client, 'Integration Test - Maint Flag');
      let maintenanceID: number | undefined;

      try {
        await expectMaintenanceFlag(client, monitorID, false, 'creating the monitor');

        const createResult = (await client.callTool({
          name: 'createMaintenanceWindow',
          arguments: {
            title: 'Integration Test - Maint Flag',
            strategy: 'manual',
            active: true,
            monitorIDs: [monitorID],
          },
        })) as CallToolResult;
        maintenanceID = extractID(createResult, 'createMaintenanceWindow', 'maintenanceID');
        await expectMaintenanceFlag(client, monitorID, true, 'creating an active window covering it');
        console.log('  ✓ maintenance: true right after createMaintenanceWindow');

        extractText(
          (await client.callTool({
            name: 'setMaintenanceWindowActive',
            arguments: { maintenanceID, active: false },
          })) as CallToolResult,
          'setMaintenanceWindowActive'
        );
        await expectMaintenanceFlag(client, monitorID, false, 'switching the window off');

        extractText(
          (await client.callTool({
            name: 'setMaintenanceWindowActive',
            arguments: { maintenanceID, active: true },
          })) as CallToolResult,
          'setMaintenanceWindowActive'
        );
        await expectMaintenanceFlag(client, monitorID, true, 'switching the window back on');
        console.log('  ✓ maintenance flag follows setMaintenanceWindowActive off / on');

        extractText(
          (await client.callTool({
            name: 'updateMaintenanceWindow',
            arguments: { maintenanceID, monitorIDs: [] },
          })) as CallToolResult,
          'updateMaintenanceWindow'
        );
        await expectMaintenanceFlag(client, monitorID, false, 'detaching it from the window');

        extractText(
          (await client.callTool({
            name: 'updateMaintenanceWindow',
            arguments: { maintenanceID, monitorIDs: [monitorID] },
          })) as CallToolResult,
          'updateMaintenanceWindow'
        );
        await expectMaintenanceFlag(client, monitorID, true, 'attaching it to the window again');
        console.log('  ✓ maintenance flag follows updateMaintenanceWindow monitorIDs');

        await deleteWindow(client, maintenanceID);
        maintenanceID = undefined;
        await expectMaintenanceFlag(client, monitorID, false, 'deleting the window');
        console.log('  ✓ maintenance: false right after deleteMaintenanceWindow');
      } finally {
        if (maintenanceID !== undefined) await deleteWindow(client, maintenanceID);
        await client.callTool({ name: 'deleteMonitor', arguments: { monitorID } });
      }
    },
  },
  {
    name: '#161: monitor maintenance flag clears when a single window ends',
    fn: async ({ client }) => {
      // Uptime Kuma sends nothing when a single window ends, so this relies on the MCP's own timer.
      const monitorID = await createPushMonitor(client, 'Integration Test - Maint Single End');
      let maintenanceID: number | undefined;

      try {
        const now = Date.now();
        const end = now + 20_000;
        const createResult = (await client.callTool({
          name: 'createMaintenanceWindow',
          arguments: {
            title: 'Integration Test - Single Ending',
            strategy: 'single',
            timezone: 'UTC',
            dateRange: [utcWallTime(now - 60_000), utcWallTime(end)],
            active: true,
            monitorIDs: [monitorID],
          },
        })) as CallToolResult;
        maintenanceID = extractID(createResult, 'createMaintenanceWindow', 'maintenanceID');
        await expectMaintenanceFlag(client, monitorID, true, 'creating a running single window covering it');

        // The timer fires a second after the end; allow for Kuma's answer and the refresh.
        await new Promise((resolve) => setTimeout(resolve, end - Date.now() + 5_000));
        await expectMaintenanceFlag(client, monitorID, false, 'the single window ended');
        console.log('  ✓ maintenance: false once a single window ends, with no write in between');
      } finally {
        if (maintenanceID !== undefined) await deleteWindow(client, maintenanceID);
        await client.callTool({ name: 'deleteMonitor', arguments: { monitorID } });
      }
    },
  },
  {
    name: 'updateMaintenanceWindow keeps the schedule of a cron window',
    fn: async ({ client, config }) => {
      // createMaintenanceWindow cannot make a cron window, so create one the way Kuma's own UI does.
      const kuma = new UptimeKumaClient(config.url);
      await kuma.connect();
      let maintenanceID: number | undefined;
      try {
        await kuma.login(config.username, config.password, undefined, config.jwtToken);
        const created = await kuma.createMaintenance({
          title: 'Integration Test - Cron',
          description: '',
          strategy: 'cron',
          active: true,
          intervalDay: 1,
          dateRange: [],
          timeRange: [
            { hours: 2, minutes: 0 },
            { hours: 3, minutes: 0 },
          ],
          weekdays: [],
          daysOfMonth: [],
          cron: '30 3 * * *',
          durationMinutes: 45,
          timezoneOption: null,
        });
        maintenanceID = created.maintenanceID!;

        // A cron window used to fail listMaintenanceWindows' output schema, breaking the listing.
        const listed = await findWindow(client, maintenanceID);
        if (listed.strategy !== 'cron') throw new Error(`Listed with strategy ${listed.strategy}`);

        const result = (await client.callTool({
          name: 'updateMaintenanceWindow',
          arguments: { maintenanceID, title: 'Integration Test - Cron (edited)' },
        })) as CallToolResult;
        extractText(result, 'updateMaintenanceWindow');

        const stored = await kuma.fetchMaintenance(maintenanceID);
        if (stored.title !== 'Integration Test - Cron (edited)') throw new Error(`Title not updated: ${stored.title}`);
        if (stored.strategy !== 'cron') throw new Error(`Strategy changed: ${stored.strategy}`);
        if (stored.cron !== '30 3 * * *') throw new Error(`cron not kept: ${JSON.stringify(stored.cron)}`);
        if (stored.durationMinutes !== 45)
          throw new Error(`durationMinutes not kept: ${JSON.stringify(stored.durationMinutes)}`);
        console.log('  ✓ updateMaintenanceWindow on a cron window keeps cron and durationMinutes');
      } finally {
        if (maintenanceID !== undefined) await kuma.deleteMaintenance(maintenanceID);
        kuma.disconnect();
      }
    },
  },
  {
    name: 'createMaintenanceWindow accepts the cron strategy',
    fn: async ({ client }) => {
      const result = (await client.callTool({
        name: 'createMaintenanceWindow',
        arguments: {
          title: 'Integration Test - Cron Create',
          strategy: 'cron',
          cron: '30 3 * * *',
          durationMinutes: 45,
        },
      })) as CallToolResult;
      const maintenanceID = extractID(result, 'createMaintenanceWindow', 'maintenanceID');
      try {
        extractText(result, 'createMaintenanceWindow');
        const found = await findWindow(client, maintenanceID);
        if (found.cron !== '30 3 * * *' || found.durationMinutes !== 45) {
          throw new Error(
            `Schedule not stored: cron ${JSON.stringify(found.cron)}, durationMinutes ${JSON.stringify(found.durationMinutes)}`
          );
        }
      } finally {
        await deleteWindow(client, maintenanceID);
      }
      console.log('  ✓ createMaintenanceWindow with strategy cron');
    },
  },
  {
    name: 'write tools report a missing window as not found',
    fn: async ({ client }) => {
      const missingID = 999999;
      const calls: Array<[string, Record<string, unknown>]> = [
        ['updateMaintenanceWindow', { maintenanceID: missingID, title: 'x' }],
        ['setMaintenanceWindowActive', { maintenanceID: missingID, active: false }],
        ['setMaintenanceWindowActive', { maintenanceID: missingID, active: true }],
        // Uptime Kuma itself answers ok: true here.
        ['deleteMaintenanceWindow', { maintenanceID: missingID }],
      ];

      for (const [name, args] of calls) {
        const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
        const text = (result.content as any[])?.find((c: any) => c.type === 'text')?.text ?? '';
        if (!result.isError || !text.includes(`Maintenance window ${missingID} not found`)) {
          throw new Error(`${name} on a missing window should fail with "not found", got: ${text}`);
        }
      }
      console.log('  ✓ update / set active / delete refuse a missing window');
    },
  },
];
