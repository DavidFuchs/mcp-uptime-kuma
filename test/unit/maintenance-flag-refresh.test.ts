import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { UptimeKumaClient } from '../../src/uptime-kuma-client.js';
import { createMockSocket, injectSocket } from './helpers.js';

/**
 * Issue #161. Uptime Kuma computes a monitor's `maintenance` flag only when it builds the full
 * monitor list, and never sends that list when a maintenance window starts, ends or changes.
 * The client has to ask for it again, the way Kuma's own web UI does.
 */

type Handlers = Record<string, (...args: unknown[]) => void>;

const ack = (args: unknown[], response: unknown) => (args[args.length - 1] as (r: unknown) => void)(response);

/** A connected, logged-in client whose socket answers the events in `extra`. */
async function setup(extra: Handlers = {}) {
  const client = new UptimeKumaClient('http://localhost:3001');
  let monitorListRequests = 0;
  let maintenanceListRequests = 0;
  const handlers: Handlers = {
    login: (...args) => ack(args, { ok: true }),
    getMonitorList: (...args) => {
      monitorListRequests++;
      // Kuma pushes monitorList before it acknowledges.
      onHandlers.monitorList({ '1': { id: 1, name: 'Web', maintenance: false } });
      ack(args, { ok: true });
    },
    getMaintenanceList: (...args) => {
      maintenanceListRequests++;
      ack(args, { ok: true });
    },
    ...extra,
  };
  const { socket, onHandlers } = createMockSocket(handlers);
  injectSocket(client, socket);
  await client.login('admin', 'password');

  // What afterLogin sends: the monitor list first, then the maintenance list.
  onHandlers.monitorList({ '1': { id: 1, name: 'Web', maintenance: true } });
  onHandlers.maintenanceList({ '7': { id: 7, title: 'Window', strategy: 'manual', status: 'under-maintenance' } });

  return {
    client,
    onHandlers,
    socket,
    monitorListRequests: () => monitorListRequests,
    maintenanceListRequests: () => maintenanceListRequests,
  };
}

describe('UptimeKumaClient - keeping the monitor maintenance flag current (#161)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('maintenanceList pushes', () => {
    it('does not re-request the monitor list for the push that follows login', async () => {
      const { monitorListRequests } = await setup();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(monitorListRequests()).toBe(0);
    });

    it('re-requests the monitor list when a window changes status', async () => {
      const { client, onHandlers, monitorListRequests } = await setup();

      onHandlers.maintenanceList({ '7': { id: 7, title: 'Window', strategy: 'manual', status: 'inactive' } });
      await vi.advanceTimersByTimeAsync(5_000);

      expect(monitorListRequests()).toBe(1);
      expect(client.getMonitor(1)?.maintenance).toBe(false);
    });

    it('re-requests the monitor list when a window is deleted', async () => {
      const { onHandlers, monitorListRequests } = await setup();

      onHandlers.maintenanceList({});
      await vi.advanceTimersByTimeAsync(5_000);

      expect(monitorListRequests()).toBe(1);
    });

    it('collapses a burst of pushes into one request', async () => {
      const { onHandlers, monitorListRequests } = await setup();

      onHandlers.maintenanceList({ '7': { id: 7, status: 'inactive' } });
      onHandlers.maintenanceList({ '7': { id: 7, status: 'under-maintenance' } });
      onHandlers.maintenanceList({ '7': { id: 7, status: 'inactive' } });
      await vi.advanceTimersByTimeAsync(5_000);

      expect(monitorListRequests()).toBe(1);
    });

    it('leaves the monitor list alone when no window was added, removed or changed status', async () => {
      const { onHandlers, monitorListRequests } = await setup();

      // What listMaintenanceWindows' own refresh brings back when nothing happened.
      onHandlers.maintenanceList({
        '7': { id: 7, title: 'Window', strategy: 'manual', status: 'under-maintenance' },
      });
      await vi.advanceTimersByTimeAsync(5_000);

      expect(monitorListRequests()).toBe(0);
    });
  });

  describe("the MCP's own maintenance writes", () => {
    const writes: Array<[string, (c: UptimeKumaClient) => Promise<unknown>]> = [
      ['addMonitorMaintenance', (c) => c.setMonitorMaintenance(7, [1])],
      ['editMaintenance', (c) => c.editMaintenance({ id: 7, title: 'x' })],
      ['pauseMaintenance', (c) => c.pauseMaintenance(7)],
      ['resumeMaintenance', (c) => c.resumeMaintenance(7)],
      ['deleteMaintenance', (c) => c.deleteMaintenance(7)],
    ];

    it.each(writes)('%s has the fresh monitor list before it resolves', async (event, write) => {
      const { client, monitorListRequests } = await setup({ [event]: (...args) => ack(args, { ok: true }) });

      await write(client);

      expect(monitorListRequests()).toBe(1);
      expect(client.getMonitor(1)?.maintenance).toBe(false);
    });

    it('does not fail the write when the refresh fails', async () => {
      const { client } = await setup({
        pauseMaintenance: (...args) => ack(args, { ok: true }),
        getMonitorList: (...args) => ack(args, { ok: false, msg: 'boom' }),
      });

      await expect(client.pauseMaintenance(7)).resolves.toMatchObject({ ok: true });
    });

    it('does not refresh twice when its own write also triggers a push', async () => {
      const { client, onHandlers, monitorListRequests } = await setup({
        pauseMaintenance: (...args) => {
          // Kuma pushes the changed maintenance list before acknowledging.
          onHandlers.maintenanceList({ '7': { id: 7, status: 'inactive' } });
          ack(args, { ok: true });
        },
      });

      await client.pauseMaintenance(7);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(monitorListRequests()).toBe(1);
    });

    it("createMaintenance keeps the refresh its push scheduled, so another window's change is not lost", async () => {
      // Window 7 ended in the same second the new window 8 was created.
      const { client, onHandlers, monitorListRequests } = await setup({
        addMaintenance: (...args) => {
          onHandlers.maintenanceList({
            '7': { id: 7, status: 'ended' },
            '8': { id: 8, status: 'under-maintenance' },
          });
          ack(args, { ok: true, maintenanceID: 8 });
        },
      });

      await client.createMaintenance({ title: 'New' });
      await vi.advanceTimersByTimeAsync(5_000);

      expect(monitorListRequests()).toBe(1);
      expect(client.getMonitor(1)?.maintenance).toBe(false);
    });

    it('createMaintenance followed by addMonitorMaintenance asks for the monitor list once', async () => {
      const { client, onHandlers, monitorListRequests } = await setup({
        addMaintenance: (...args) => {
          onHandlers.maintenanceList({
            '7': { id: 7, status: 'under-maintenance' },
            '8': { id: 8, status: 'under-maintenance' },
          });
          ack(args, { ok: true, maintenanceID: 8 });
        },
        addMonitorMaintenance: (...args) => ack(args, { ok: true }),
      });

      await client.createMaintenance({ title: 'New' });
      await client.setMonitorMaintenance(8, [1]);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(monitorListRequests()).toBe(1);
    });

    it('waits for a refresh already under way, so its older answer cannot land last', async () => {
      const pending: Array<() => void> = [];
      const { client, onHandlers } = await setup({
        pauseMaintenance: (...args) => ack(args, { ok: true }),
        getMonitorList: (...args) => {
          // The first request read the database before the write; the second after it.
          const maintenance = pending.length === 0;
          pending.push(() => {
            onHandlers.monitorList({ '1': { id: 1, name: 'Web', maintenance } });
            ack(args, { ok: true });
          });
        },
      });

      // A window's status changed, and its refresh is sent but not yet answered.
      onHandlers.maintenanceList({ '7': { id: 7, status: 'scheduled' } });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(pending).toHaveLength(1);

      const write = client.pauseMaintenance(7);
      await vi.advanceTimersByTimeAsync(0);
      expect(pending).toHaveLength(1);

      pending[0]();
      await vi.advanceTimersByTimeAsync(0);
      expect(pending).toHaveLength(2);
      pending[1]();
      await write;

      expect(client.getMonitor(1)?.maintenance).toBe(false);
    });
  });

  describe('the end of a single window', () => {
    // Uptime Kuma sends nothing when a single window ends. Its end is in the list entry as
    // wall time in the window's timezone, with that timezone's offset alongside.
    const singleWindow = (endDate: string, status = 'under-maintenance') => ({
      '9': {
        id: 9,
        strategy: 'single',
        status,
        timezoneOffset: '+02:00',
        timeslotList: [{ startDate: '2026-12-05 10:00:00', endDate }],
      },
    });

    it('asks for the maintenance list again once the window has ended', async () => {
      vi.setSystemTime(new Date('2026-12-05T10:00:00Z'));
      const { onHandlers, maintenanceListRequests } = await setup();

      // 13:00 at +02:00 is 11:00Z, an hour away.
      onHandlers.maintenanceList(singleWindow('2026-12-05 13:00:00'));

      await vi.advanceTimersByTimeAsync(59 * 60_000);
      expect(maintenanceListRequests()).toBe(0);

      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(maintenanceListRequests()).toBe(1);
    });

    it('does not set a timer for a window that is not running', async () => {
      vi.setSystemTime(new Date('2026-12-05T10:00:00Z'));
      const { onHandlers, maintenanceListRequests } = await setup();

      onHandlers.maintenanceList(singleWindow('2026-12-05 13:00:00', 'scheduled'));
      await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);

      expect(maintenanceListRequests()).toBe(0);
    });

    it('checks again a minute later when Kuma still reports a window running past its end', async () => {
      // The offset Kuma sends is the timezone's offset now, which can be off by a DST shift.
      vi.setSystemTime(new Date('2026-12-05T12:00:00Z'));
      const { onHandlers, maintenanceListRequests } = await setup();

      onHandlers.maintenanceList(singleWindow('2026-12-05 13:00:00'));
      await vi.advanceTimersByTimeAsync(61_000);

      expect(maintenanceListRequests()).toBe(1);
    });

    it('drops the timer when the client disconnects', async () => {
      vi.setSystemTime(new Date('2026-12-05T10:00:00Z'));
      const { client, onHandlers, maintenanceListRequests } = await setup();

      onHandlers.maintenanceList(singleWindow('2026-12-05 13:00:00'));
      client.disconnect();
      await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);

      expect(maintenanceListRequests()).toBe(0);
    });
  });
});
