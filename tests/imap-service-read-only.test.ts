import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ImapService } from '../src/services/imap-service.js';
import { startFakeImapServer } from './helpers/fake-imap-server.js';

// Drives the real imapflow client against a scripted loopback server, because
// the point is how imapflow switches between SELECT and EXAMINE.
describe('mailbox access mode', () => {
  let imap: Awaited<ReturnType<typeof startFakeImapServer>>;
  let service: ImapService;

  beforeEach(async () => {
    imap = await startFakeImapServer();
    service = new ImapService();
    service.setAccountManager({
      getAccount: (id: string) => ({
        id, name: 'test', host: '127.0.0.1', port: imap.port, user: 'u', password: 'p', tls: false,
      }),
    } as any);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await service.disconnect('a');
    await imap.close();
  });

  it.each<[string, () => Promise<unknown>]>([
    ['searchEmails', () => service.searchEmails('a', 'INBOX', {})],
    ['fetchHeadersForUids', () => service.fetchHeadersForUids('a', 'INBOX', [1])],
    ['getLatestEmails', () => service.getLatestEmails('a', 'INBOX', 5)],
    ['getEmailContent', () => service.getEmailContent('a', 'INBOX', 1)],
    ['findThreadMessages', () => service.findThreadMessages('a', 'INBOX', 'Other', { includeBody: true })],
    ['findEmailByMessageId', () => service.findEmailByMessageId('a', '<1@example.com>')],
    ['selectFolder', () => service.selectFolder('a', 'INBOX')],
  ])('%s opens mailboxes with EXAMINE only', async (_name, run) => {
    await run();
    expect(imap.opened().length).toBeGreaterThan(0);
    expect(imap.opened().filter((c) => !c.startsWith('EXAMINE '))).toEqual([]);
  });

  it('reopens read-write for a write after a read, and read-only again afterwards', async () => {
    await service.getLatestEmails('a', 'INBOX', 1);
    expect(await service.markAsRead('a', 'INBOX', 1)).toMatchObject({ success: true });
    await service.getLatestEmails('a', 'INBOX', 1);

    expect(imap.opened()).toEqual(['EXAMINE INBOX', 'SELECT INBOX', 'EXAMINE INBOX']);
  });

  it.each<[string, RegExp, () => Promise<unknown>]>([
    ['markAsUnread', /^UID STORE 1 -FLAGS/, () => service.markAsUnread('a', 'INBOX', 1)],
    ['moveEmail', /^UID MOVE 1 Other/, () => service.moveEmail('a', 'INBOX', 1, 'Other')],
    ['deleteEmail', /^UID MOVE 1 Trash/, () => service.deleteEmail('a', 'INBOX', 1)],
    ['bulkDelete', /^UID MOVE 1 Trash/, () => service.bulkDelete('a', 'INBOX', [1])],
  ])('%s works on a mailbox last opened by selectFolder', async (_name, expected, write) => {
    await service.selectFolder('a', 'INBOX');
    await write();

    expect(imap.opened().at(-1)).toBe('SELECT INBOX');
    expect(imap.commands.some((c) => expected.test(c))).toBe(true);
  });

  it('selectFolder does not switch the mailbox under a concurrent read or write', async () => {
    const [search, , latest, marked] = await Promise.all([
      service.searchEmails('a', 'INBOX', {}),
      service.selectFolder('a', 'Other'),
      service.getLatestEmails('a', 'INBOX', 1),
      service.markAsRead('a', 'INBOX', 1),
      service.selectFolder('a', 'Other'),
    ]);

    expect(search.map((m) => m.subject)).toEqual(['in INBOX']);
    expect(latest.map((m) => m.subject)).toEqual(['in INBOX']);
    expect(marked.success).toBe(true);
    // The mailbox open at the time of the STORE is the one it was meant for.
    const store = imap.commands.findIndex((c) => c.startsWith('UID STORE'));
    const openedBefore = imap.commands.slice(0, store).filter((c) => /^(SELECT|EXAMINE) /.test(c));
    expect(openedBefore.at(-1)).toBe('SELECT INBOX');
  });

  it('shares one connection between calls that arrive before it is open', async () => {
    await Promise.all(Array.from({ length: 5 }, () => service.listFolders('a')));
    expect(imap.connectionCount()).toBe(1);
  });

  it('reconnects once for calls that arrive after the connection was lost', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await service.listFolders('a');
    imap.dropConnections();
    await vi.waitFor(() => {
      expect((service as any).connections.get('a').isConnected).toBe(false);
    });

    await Promise.all(Array.from({ length: 5 }, () => service.listFolders('a')));
    expect(imap.connectionCount()).toBe(2);
  });
});
