import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createHttpApp, loadHttpConfig, startHttpServer, HTTP_TOOLS } from '../src/http.js';
import { ImapService } from '../src/services/imap-service.js';
import { startFakeImapServer } from './helpers/fake-imap-server.js';

const TOKEN = 'dummy-token-for-tests-0123456789abcdef';
const HOST = 'mail-mcp.example.com';

const EXPECTED_TOOLS = [
  'imap_find_email_by_message_id',
  'imap_find_thread_messages',
  'imap_folder_status',
  'imap_get_email',
  'imap_get_latest_emails',
  'imap_get_unread_count',
  'imap_list_accounts',
  'imap_list_folders',
  'imap_search_emails',
];

interface Reply { status: number; text: string; headers: http.IncomingHttpHeaders }

function request(
  port: number,
  { method = 'POST', path = '/mcp', headers = {}, body }: {
    method?: string; path?: string; headers?: Record<string, string>; body?: string;
  } = {}
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path,
      headers: {
        Host: HOST,
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...headers,
      },
    }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text, headers: res.headers }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const rpc = (method: string, params: unknown = {}) =>
  JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });

/** The JSON-RPC message inside a one-event SSE response. */
const rpcReply = (reply: Reply) => JSON.parse(reply.text.match(/^data: (.*)$/m)![1]);

describe('HTTP configuration', () => {
  const load = (env: Record<string, string>) => loadHttpConfig({ IMAP_MCP_HTTP_TOKEN: TOKEN, ...env });

  it('refuses a missing, short or malformed token', () => {
    expect(() => loadHttpConfig({})).toThrow(/IMAP_MCP_HTTP_TOKEN/);
    expect(() => load({ IMAP_MCP_HTTP_TOKEN: 'x'.repeat(31) })).toThrow(/at least 32/);
    expect(() => load({ IMAP_MCP_HTTP_TOKEN: ' '.repeat(40) })).toThrow(/at least 32/);
    expect(() => load({ IMAP_MCP_HTTP_TOKEN: 'x'.repeat(32) })).not.toThrow();
  });

  it('removes the token from the environment, even when it is rejected', () => {
    for (const token of [TOKEN, 'short']) {
      const env: NodeJS.ProcessEnv = { IMAP_MCP_HTTP_TOKEN: token };
      try { loadHttpConfig(env); } catch { /* expected for the short one */ }
      expect(env).not.toHaveProperty('IMAP_MCP_HTTP_TOKEN');
    }
  });

  it('defaults to loopback and allows only the listening address and localhost', () => {
    const config = load({});
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(3110);
    expect([...config.allowedHosts]).toEqual(['127.0.0.1:3110', 'localhost:3110']);
    expect([...load({ IMAP_MCP_HTTP_HOST: '::1' }).allowedHosts]).toEqual(['[::1]:3110', 'localhost:3110']);
  });

  it.each(['0.0.0.0', '::', '0:0:0:0:0:0:0:0', '::0', '::ffff:0.0.0.0', '::ffff:0:0', '::%lo0', '0', '[::]', '*', 'example.com'])(
    'refuses to listen on %s',
    (host) => {
      expect(() => load({ IMAP_MCP_HTTP_HOST: host })).toThrow(/IMAP_MCP_HTTP_HOST/);
    }
  );

  it.each(['0', '65536', 'abc', '1e3'])('refuses port %s', (port) => {
    expect(() => load({ IMAP_MCP_HTTP_PORT: port })).toThrow(/IMAP_MCP_HTTP_PORT/);
  });

  it('replaces the default Host list with IMAP_MCP_HTTP_ALLOWED_HOSTS', () => {
    const config = load({ IMAP_MCP_HTTP_ALLOWED_HOSTS: ` 192.0.2.1:3110, ${HOST.toUpperCase()} ,` });
    expect([...config.allowedHosts]).toEqual(['192.0.2.1:3110', HOST]);
    expect(() => load({ IMAP_MCP_HTTP_ALLOWED_HOSTS: '*' })).toThrow(/ALLOWED_HOSTS/);
    expect(() => load({ IMAP_MCP_HTTP_ALLOWED_HOSTS: 'https://example.com' })).toThrow(/ALLOWED_HOSTS/);
  });

  it('exits with an error when started without a token', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'imap-http-'));
    try {
      const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/http.ts'], {
        env: { PATH: process.env.PATH, HOME: home }, encoding: 'utf8', timeout: 20000,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('IMAP_MCP_HTTP_TOKEN must be set');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('HTTP endpoint', () => {
  let server: http.Server;
  let port: number;
  let imap: Awaited<ReturnType<typeof startFakeImapServer>>;
  let imapService: ImapService;
  const log = vi.fn();
  const accountManager = {
    resolveAccountId: () => 'a',
    getAllAccounts: () => [],
    getAccount: (id: string) => ({
      id, name: 'test', host: '127.0.0.1', port: imap.port, user: 'u', password: 'p', tls: false,
    }),
  };

  beforeAll(async () => {
    imap = await startFakeImapServer();
    imapService = new ImapService();
    imapService.setAccountManager(accountManager as any);
    const app = createHttpApp(
      { tokenHash: createHash('sha256').update(TOKEN).digest(), allowedHosts: new Set([HOST]) },
      { imapService, accountManager, smtpService: {}, spamService: {} } as any,
      log
    );
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await imapService.disconnect('a');
    await imap.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    log.mockClear();
    imap.commands.length = 0;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('answers /health without a token and without details', async () => {
    const reply = await request(port, { method: 'GET', path: '/health', headers: { Authorization: '' } });
    expect(reply.status).toBe(200);
    expect(reply.text).toBe('{"ok":true}');
  });

  it.each(['', `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(0, -1)}`, 'Bearer ', `Basic ${TOKEN}`, TOKEN])(
    'rejects Authorization "%s" with 401',
    async (authorization) => {
      const reply = await request(port, { headers: { Authorization: authorization }, body: rpc('tools/list') });
      expect(reply.status).toBe(401);
    }
  );

  it('rejects a bad token before the body arrives', async () => {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, method: 'POST', path: '/mcp',
        headers: { Host: HOST, Authorization: 'Bearer wrong', 'Content-Length': '1000' },
      }, (res) => {
        resolve(res.statusCode);
        req.destroy();
      });
      req.on('error', reject);
      req.flushHeaders(); // the promised body is never sent
    });
    expect(status).toBe(401);
  });

  it.each(['evil.example.com', `${HOST}:3110`, `${HOST}.evil.example`, 'localhost'])(
    'rejects Host %s even with a valid token',
    async (host) => {
      expect((await request(port, { headers: { Host: host }, body: rpc('tools/list') })).status).toBe(403);
      expect((await request(port, { method: 'GET', path: '/health', headers: { Host: host } })).status).toBe(403);
    }
  );

  it('rejects a body over 1 MB', async () => {
    const fits = rpc('ping', { pad: 'x'.repeat(1024 * 1024 - 200) });
    expect((await request(port, { body: fits })).status).toBe(200);
    expect((await request(port, { body: rpc('ping', { pad: 'x'.repeat(1024 * 1024) }) })).status).toBe(413);
  });

  it('serves POST /mcp only, and sends no CORS headers', async () => {
    expect((await request(port, { method: 'GET' })).status).toBe(405);
    expect((await request(port, { method: 'DELETE' })).status).toBe(405);
    expect((await request(port, { path: '/other' })).status).toBe(404);
    const reply = await request(port, {
      headers: { Origin: 'https://evil.example.com' }, body: rpc('tools/list'),
    });
    expect(Object.keys(reply.headers).filter((h) => h.startsWith('access-control-'))).toEqual([]);
  });

  it.each([{}, { IMAP_MCP_ENABLED_TOOLS: 'imap_send_email' }, { IMAP_MCP_READ_ONLY: 'true' }])(
    'lists exactly the nine fixed tools with env %o',
    async (env: Record<string, string>) => {
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      const reply = rpcReply(await request(port, { body: rpc('tools/list') }));
      expect(reply.result.tools.map((t: any) => t.name).sort()).toEqual(EXPECTED_TOOLS);
      expect([...HTTP_TOOLS].sort()).toEqual(EXPECTED_TOOLS);
    }
  );

  it.each(['imap_send_email', 'imap_download_attachment', 'imap_mark_as_read'])(
    'refuses to call %s',
    async (name) => {
      vi.stubEnv('IMAP_MCP_ENABLED_TOOLS', name);
      const reply = rpcReply(await request(port, { body: rpc('tools/call', { name, arguments: {} }) }));
      expect(reply.error ?? reply.result.isError).toBeTruthy();
      expect(log.mock.calls[0][0]).toMatchObject({ tool: 'unknown', result: 'error' });
    }
  );

  const calls: Array<[string, Record<string, unknown>]> = [
    ['imap_list_accounts', {}],
    ['imap_list_folders', {}],
    ['imap_folder_status', { folder: 'INBOX' }],
    ['imap_get_unread_count', {}],
    ['imap_search_emails', { searchAllFolders: true }],
    ['imap_get_latest_emails', { includeBody: true }],
    ['imap_get_email', { uid: 1 }],
    ['imap_find_thread_messages', { sourceFolder: 'INBOX', searchFolder: 'Other', includeBody: true }],
    ['imap_find_email_by_message_id', { accountId: 'a', messageId: '<1@example.com>' }],
  ];

  it('has a read-only case for every tool', () => {
    expect(calls.map(([name]) => name).sort()).toEqual(EXPECTED_TOOLS);
  });

  it.each(calls)('%s never opens a mailbox read-write', async (name, args) => {
    await imapService.disconnect('a'); // start with no mailbox open
    imap.commands.length = 0;
    const reply = rpcReply(await request(port, { body: rpc('tools/call', { name, arguments: args }) }));
    expect(reply.result.isError).toBeFalsy();
    expect(reply.result.content[0].text).not.toContain('"success": false');

    const usesMailbox = !['imap_list_accounts', 'imap_list_folders'].includes(name);
    expect(imap.opened().length > 0).toBe(usesMailbox);
    expect(imap.opened().filter((c) => !c.startsWith('EXAMINE '))).toEqual([]);
    expect(imap.commands.filter((c) => /STORE|MOVE|COPY|EXPUNGE|APPEND|BODY\[/.test(c))).toEqual([]);
  });

  it('keeps concurrent requests on their own mailbox', async () => {
    const call = (name: string, args: unknown) =>
      request(port, { body: rpc('tools/call', { name, arguments: args }) }).then(rpcReply);
    const replies = await Promise.all(Array.from({ length: 12 }, (_, i) => {
      const folder = i % 2 ? 'INBOX' : 'Other';
      return i % 3 === 0
        ? call('imap_folder_status', { folder }).then(() => null)
        : call('imap_get_latest_emails', { folder }).then((r) => [folder, JSON.parse(r.result.content[0].text)]);
    }));
    for (const reply of replies) {
      if (reply) expect(reply[1].messages[0].subject).toBe(`in ${reply[0]}`);
    }
  });
});

describe('HTTP endpoint with SDK clients of both protocol eras', () => {
  let server: http.Server;
  let port: number;
  let imap: Awaited<ReturnType<typeof startFakeImapServer>>;
  let imapService: ImapService;
  const log = vi.fn();
  const allowedHosts = new Set<string>();
  const accountManager = {
    resolveAccountId: () => 'a',
    getAllAccounts: () => [],
    getAccount: (id: string) => ({
      id, name: 'test', host: '127.0.0.1', port: imap.port, user: 'u', password: 'p', tls: false,
    }),
  };
  /** What each POST carried (JSON-RPC method, MCP-Protocol-Version) and got back (status, any CORS header). */
  let wire: Array<{ method: string; version: string | null; status: number; cors: boolean }>;

  beforeAll(async () => {
    imap = await startFakeImapServer();
    imapService = new ImapService();
    imapService.setAccountManager(accountManager as any);
    const app = createHttpApp(
      { tokenHash: createHash('sha256').update(TOKEN).digest(), allowedHosts },
      { imapService, accountManager, smtpService: {}, spamService: {} } as any,
      log
    );
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    port = (server.address() as AddressInfo).port;
    // Node's fetch cannot set Host, so admit the address the client dials.
    allowedHosts.add(`127.0.0.1:${port}`);
  });

  afterAll(async () => {
    await imapService.disconnect('a');
    await imap.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    log.mockClear();
    imap.commands.length = 0;
    wire = [];
  });

  async function connect(options: ConstructorParameters<typeof Client>[1] = {}, token = TOKEN) {
    const client = new Client({ name: 'test-client', version: '1.0.0' }, options);
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}`, Origin: 'https://evil.example.com' } },
      fetch: async (url, init) => {
        const response = await fetch(url, init);
        if (init?.method === 'POST' && typeof init.body === 'string') {
          const headers = new Headers(init.headers);
          wire.push({
            method: JSON.parse(init.body).method,
            version: headers.get('mcp-protocol-version'),
            status: response.status,
            cors: [...response.headers.keys()].some((h) => h.startsWith('access-control-')),
          });
        }
        return response;
      },
    });
    await client.connect(transport);
    return client;
  }

  async function listAndCall(client: Client) {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOLS);
    const result = await client.callTool({ name: 'imap_folder_status', arguments: { folder: 'INBOX' } });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse((result.content as any)[0].text)).toMatchObject({ folder: 'INBOX', messages: { total: 1 } });
    expect(imap.opened().filter((c) => !c.startsWith('EXAMINE '))).toEqual([]);
    expect(log.mock.calls.map(([entry]) => [entry.tool, entry.result])).toEqual([['imap_folder_status', 'ok']]);
    expect(wire.some((w) => w.cors)).toBe(false);
    await client.close();
  }

  it('serves a 2025-11-25 client that opens with initialize', async () => {
    const client = await connect();
    expect(client.getProtocolEra()).toBe('legacy');
    expect(client.getNegotiatedProtocolVersion()).toBe('2025-11-25');
    await listAndCall(client);
    expect(wire.map((w) => w.method)).toEqual([
      'initialize', 'notifications/initialized', 'tools/list', 'tools/call',
    ]);
    expect(wire.every((w) => w.status < 300)).toBe(true);
  });

  it('serves a client pinned to 2026-07-28 (server/discover, no initialize)', async () => {
    const client = await connect({ versionNegotiation: { mode: { pin: '2026-07-28' } } });
    expect(client.getProtocolEra()).toBe('modern');
    expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
    await listAndCall(client);
    expect(wire.map((w) => w.method)).toEqual(['server/discover', 'tools/list', 'tools/call']);
    expect(wire.every((w) => w.version === '2026-07-28' && w.status === 200)).toBe(true);
  });

  it('lands a negotiating client on 2026-07-28', async () => {
    const client = await connect({ versionNegotiation: { mode: 'auto' } });
    expect(client.getProtocolEra()).toBe('modern');
    await listAndCall(client);
  });

  it('still requires the bearer token from a 2026-07-28 client', async () => {
    await expect(
      connect({ versionNegotiation: { mode: { pin: '2026-07-28' } } }, `${TOKEN}x`)
    ).rejects.toThrow();
    expect(wire.map((w) => [w.method, w.status])).toEqual([['server/discover', 401]]);
  });

  it('answers a bare tools/list without initialize (the health-check script)', async () => {
    const reply = await request(port, {
      headers: { Host: `127.0.0.1:${port}` },
      body: rpc('tools/list'),
    });
    expect(reply.status).toBe(200);
    expect(rpcReply(reply).result.tools.map((t: any) => t.name).sort()).toEqual(EXPECTED_TOOLS);
  });
});

describe('HTTP logging', () => {
  it('records only time, tool, result and duration', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'imap-http-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const savedConsole = { ...console };
    const output: string[] = [];
    const capture = ((chunk: unknown) => { output.push(String(chunk)); return true; }) as any;

    // The service prints and throws text quoting the search, as a server reply might.
    vi.spyOn(ImapService.prototype, 'searchEmails').mockImplementation(async (_a, _f, criteria) => {
      console.error('server said', criteria.subject);
      console.log('server said', criteria.subject);
      throw new Error(`rejected: ${criteria.subject}`);
    });
    vi.spyOn(ImapService.prototype, 'getLatestEmails').mockResolvedValue([
      { uid: 1, subject: 'SECRET-SUBJECT', date: new Date(), from: 'SECRET-SENDER', to: [], messageId: '', flags: [] } as any,
    ]);

    const probe = http.createServer().listen(0, '127.0.0.1');
    await new Promise((resolve) => probe.once('listening', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise((resolve) => probe.close(resolve));

    fs.mkdirSync(path.join(home, '.imap-mcp'));
    fs.writeFileSync(path.join(home, '.imap-mcp', 'accounts.json'), JSON.stringify([
      { id: 'a', name: 'SECRET-ACCOUNT', host: 'imap.example.com', port: 993, user: 'u', password: '', tls: true },
    ]));

    const env = { IMAP_MCP_HTTP_TOKEN: TOKEN, IMAP_MCP_HTTP_PORT: String(port) };
    vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    vi.spyOn(process.stderr, 'write').mockImplementation(capture);
    for (const method of ['log', 'error', 'warn', 'info', 'debug'] as const) console[method] = capture;
    let server: http.Server | undefined;
    const replies: Reply[] = [];
    try {
      server = await startHttpServer(env);
      const headers = { Host: `localhost:${port}` };
      const call = (name: string, args: unknown) => rpc('tools/call', { name, arguments: args });
      replies.push(await request(port, { headers, body: call('imap_search_emails', { subject: 'SECRET-QUERY' }) }));
      replies.push(await request(port, { headers, body: call('imap_get_latest_emails', {}) }));
      replies.push(await request(port, { headers, body: call('SECRET-TOOL', {}) }));
      replies.push(await request(port, { headers, body: '{"SECRET-BODY' }));
      replies.push(await request(port, { headers: { ...headers, Authorization: 'Bearer SECRET-WRONG-TOKEN' } }));
    } finally {
      server?.closeAllConnections();
      server?.close();
      vi.restoreAllMocks();
      Object.assign(console, savedConsole);
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    }

    // The caller does get the details; the log does not.
    expect(replies.map((r) => r.status)).toEqual([200, 200, 200, 400, 401]);
    expect(replies[0].text).toContain('SECRET-QUERY');
    expect(replies[1].text).toContain('SECRET-SUBJECT');

    const text = output.join('');
    expect(text).not.toContain('SECRET');
    expect(text).not.toContain(TOKEN);
    const entries = text.trim().split('\n').map((line) => JSON.parse(line));
    for (const entry of entries) {
      expect(Object.keys(entry)).toEqual(['time', 'tool', 'result', 'durationMs']);
    }
    expect(entries.map((e) => [e.tool, e.result])).toEqual([
      ['imap_search_emails', 'error'],
      ['imap_get_latest_emails', 'ok'],
      ['unknown', 'error'],
    ]);
  });
});
