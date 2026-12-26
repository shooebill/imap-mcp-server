/**
 * Read-only Streamable HTTP entry point (`POST /mcp`).
 *
 * Unlike the stdio entry point this one is reachable over a network, so it
 * fails closed: no token, no start; the tool surface is the fixed
 * {@link HTTP_TOOLS} list regardless of `IMAP_MCP_ENABLED_TOOLS` /
 * `IMAP_MCP_READ_ONLY`; and nothing derived from mail or from the request is
 * ever logged.
 */
import { createHash, timingSafeEqual } from 'crypto';
import { realpathSync } from 'fs';
import { createServer, type Server } from 'http';
import { BlockList, isIP } from 'net';
import { pathToFileURL } from 'url';
import express, { type NextFunction, type Request as ExpressRequest, type Response as ExpressResponse } from 'express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer, type McpHttpHandler } from '@modelcontextprotocol/server';
import { AccountManager } from './services/account-manager.js';
import { ImapService } from './services/imap-service.js';
import { SmtpService } from './services/smtp-service.js';
import { SpamService } from './services/spam-service.js';
import { registerTools } from './tools/index.js';
import { PACKAGE_VERSION } from './utils/version.js';

/**
 * The only tools served over HTTP. Deliberately narrower than READ_ONLY_TOOLS:
 * `imap_download_attachment`, for one, can write to any path on this machine.
 */
export const HTTP_TOOLS: readonly string[] = [
  'imap_list_accounts',
  'imap_list_folders',
  'imap_folder_status',
  'imap_get_unread_count',
  'imap_search_emails',
  'imap_get_latest_emails',
  'imap_get_email',
  'imap_find_thread_messages',
  'imap_find_email_by_message_id',
];

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3110;
const MAX_BODY_BYTES = 1024 * 1024;

/** A configuration problem. The message never contains the offending value. */
export class HttpConfigError extends Error {}

export interface HttpConfig {
  host: string;
  port: number;
  /** SHA-256 of the bearer token; the token itself is not kept. */
  tokenHash: Buffer;
  /** Exact `Host` header values to accept, lowercased. */
  allowedHosts: ReadonlySet<string>;
}

export interface HttpServices {
  imapService: ImapService;
  accountManager: AccountManager;
  smtpService: SmtpService;
  spamService: SpamService;
}

/** One log line. Keep this list closed: it is what makes the log safe to store. */
export interface HttpLogEntry {
  time: string;
  tool: string;
  result: 'ok' | 'error' | 'aborted';
  durationMs: number;
}

const sha256 = (value: string): Buffer => createHash('sha256').update(value).digest();

/** True for every spelling of "listen on all interfaces" (0.0.0.0, ::, 0:0::0, ::ffff:0.0.0.0, ::%en0). */
function isUnspecifiedAddress(address: string): boolean {
  const unspecified = new BlockList();
  unspecified.addAddress('0.0.0.0', 'ipv4');
  unspecified.addAddress('::', 'ipv6');
  const bare = address.replace(/%.*$/, '');
  return unspecified.check(bare, isIP(bare) === 6 ? 'ipv6' : 'ipv4');
}

/** Read the HTTP settings from `env`, removing the token from it. */
export function loadHttpConfig(env: NodeJS.ProcessEnv = process.env): HttpConfig {
  const token = env.IMAP_MCP_HTTP_TOKEN ?? '';
  delete env.IMAP_MCP_HTTP_TOKEN;
  if (!/^[\x21-\x7e]{32,}$/.test(token)) {
    throw new HttpConfigError(
      'IMAP_MCP_HTTP_TOKEN must be set to at least 32 printable ASCII characters without spaces'
    );
  }

  const host = env.IMAP_MCP_HTTP_HOST?.trim().toLowerCase() || DEFAULT_HOST;
  // Literal addresses only, so that no resolver decides where we listen ("0"
  // resolves to 0.0.0.0, for example).
  if (host !== 'localhost' && !isIP(host)) {
    throw new HttpConfigError('IMAP_MCP_HTTP_HOST must be an IP address or "localhost"');
  }
  if (host !== 'localhost' && isUnspecifiedAddress(host)) {
    throw new HttpConfigError('IMAP_MCP_HTTP_HOST must not be an all-interfaces address');
  }

  const rawPort = env.IMAP_MCP_HTTP_PORT?.trim() || String(DEFAULT_PORT);
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || port < 1 || port > 65535) {
    throw new HttpConfigError('IMAP_MCP_HTTP_PORT must be a port number between 1 and 65535');
  }

  const configured = (env.IMAP_MCP_HTTP_ALLOWED_HOSTS ?? '')
    .split(',')
    .map(entry => entry.trim().toLowerCase())
    .filter(Boolean);
  if (configured.some(entry => /[\s/@*]/.test(entry))) {
    throw new HttpConfigError(
      'IMAP_MCP_HTTP_ALLOWED_HOSTS must be a comma-separated list of host or host:port values'
    );
  }
  const allowedHosts = new Set(
    configured.length > 0
      ? configured
      : [`${isIP(host) === 6 ? `[${host}]` : host}:${port}`, `localhost:${port}`]
  );

  return { host, port, tokenHash: sha256(token), allowedHosts };
}

function isAuthorized(header: string | undefined, tokenHash: Buffer): boolean {
  const match = /^Bearer +(\S+)$/i.exec(header ?? '');
  return match !== null && timingSafeEqual(sha256(match[1]), tokenHash);
}

const writeLog = (entry: HttpLogEntry): void => {
  process.stderr.write(`${JSON.stringify(entry)}\n`);
};

export function createHttpApp(
  config: Pick<HttpConfig, 'tokenHash' | 'allowedHosts'>,
  services: HttpServices,
  log: (entry: HttpLogEntry) => void = writeLog
): express.Application {
  const app = express();
  app.disable('x-powered-by');

  // Everything up to the body parser runs on headers alone. `Connection: close`
  // stops a rejected client from streaming a body we would otherwise drain.
  const reject = (res: ExpressResponse, status: number, error: string) => {
    res.status(status).set('Connection', 'close').json({ error });
  };

  app.use((req, res, next) => {
    if (!config.allowedHosts.has((req.headers.host ?? '').toLowerCase())) {
      reject(res, 403, 'Forbidden');
      return;
    }
    next();
  });

  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.use((req, res, next) => {
    if (!isAuthorized(req.headers.authorization, config.tokenHash)) {
      res.set('WWW-Authenticate', 'Bearer');
      reject(res, 401, 'Unauthorized');
      return;
    }
    next();
  });

  const mcp = createMcpHandler(() => buildServer(services), {
    // Both default to console, and their messages can quote the request.
    onerror: () => {},
    logger: {},
  });
  app.post('/mcp', express.json({ limit: MAX_BODY_BYTES, type: () => true }), (req, res) =>
    handleMcpRequest(req, res, mcp, log)
  );
  // Stateless: there is no session to stream from (GET) or to end (DELETE).
  app.all('/mcp', (_req, res) => {
    res.set('Allow', 'POST');
    reject(res, 405, 'Method Not Allowed');
  });
  app.use((_req, res) => reject(res, 404, 'Not Found'));

  // Replaces Express' default handler, which prints the error and, for a JSON
  // syntax error, would quote the request body.
  app.use((err: { status?: unknown }, _req: ExpressRequest, res: ExpressResponse, _next: NextFunction) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const status = Number(err?.status);
    if (status === 413) reject(res, 413, 'Payload Too Large');
    else if (status >= 400 && status < 500) reject(res, status, 'Bad Request');
    else reject(res, 500, 'Internal Server Error');
  });

  return app;
}

/** A fresh server exposing only {@link HTTP_TOOLS}; one is built per request. */
function buildServer(services: HttpServices): McpServer {
  const server = new McpServer({ name: 'imap-mcp-server', version: PACKAGE_VERSION });
  registerTools(
    server,
    services.imapService,
    services.accountManager,
    services.smtpService,
    services.spamService,
    HTTP_TOOLS
  );
  return server;
}

type Outcome = Exclude<HttpLogEntry['result'], 'aborted'>;

/** The log outcome of each JSON-RPC response in `value` (one message or a batch). */
function* outcomes(value: unknown): Generator<[unknown, Outcome]> {
  for (const message of Array.isArray(value) ? value : [value]) {
    if (message === null || typeof message !== 'object' || !('id' in message)) continue;
    if ('result' in message) yield [message.id, (message.result as { isError?: unknown })?.isError ? 'error' : 'ok'];
    else if ('error' in message) yield [message.id, 'error'];
  }
}

/**
 * Pass `response` through unchanged while reading the JSON-RPC responses it
 * carries, as a single JSON body or as SSE `data:` events.
 */
function observeResponse(response: Response, onMessage: (value: unknown) => void): Response {
  if (!response.body) return response;
  const sse = (response.headers.get('content-type') ?? '').includes('text/event-stream');
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  const parse = (text: string) => {
    try {
      onMessage(JSON.parse(text));
    } catch {
      // Not JSON-RPC: nothing to log.
    }
  };
  const scan = (final: boolean) => {
    if (!sse) {
      if (final) parse(buffer);
      return;
    }
    const lines = buffer.split(/\r\n|\r|\n/);
    buffer = final ? '' : lines.pop() ?? '';
    for (const line of lines) {
      if (line === '') {
        if (data.length > 0) parse(data.join('\n'));
        data = [];
      } else if (line.startsWith('data:')) {
        data.push(line.slice(line.startsWith('data: ') ? 6 : 5));
      }
    }
    if (final && data.length > 0) parse(data.join('\n'));
  };
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      scan(false);
      controller.enqueue(chunk);
    },
    flush() {
      buffer += decoder.decode();
      scan(true);
    },
  }));
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** Serve one request through the shared handler, which builds a fresh server for it. */
async function handleMcpRequest(
  req: ExpressRequest,
  res: ExpressResponse,
  mcp: McpHttpHandler,
  log: (entry: HttpLogEntry) => void
): Promise<void> {
  // Log by watching responses go out rather than by wrapping handlers, so that
  // unknown tools and invalid arguments, which never reach a handler, count too.
  const pending = new Map<unknown, { tool: string; startedAt: number }>();
  const finish = (id: unknown, result: HttpLogEntry['result']) => {
    const call = pending.get(id);
    if (!call) return;
    pending.delete(id);
    log({
      time: new Date().toISOString(),
      tool: call.tool,
      result,
      durationMs: Date.now() - call.startedAt,
    });
  };
  for (const message of Array.isArray(req.body) ? req.body : [req.body]) {
    if (message?.method === 'tools/call' && message.id !== undefined) {
      const name = message.params?.name;
      // The name is caller-supplied text: log it only when it is one of ours.
      pending.set(message.id, {
        tool: HTTP_TOOLS.includes(name) ? name : 'unknown',
        startedAt: Date.now(),
      });
    }
  }

  res.on('close', () => {
    for (const id of [...pending.keys()]) finish(id, 'aborted');
  });

  const node = toNodeHandler(
    {
      fetch: async (request, options) => {
        const response = await mcp.fetch(request, options);
        if (pending.size === 0) return response;
        return observeResponse(response, (value) => {
          for (const [id, result] of outcomes(value)) finish(id, result);
        });
      },
    },
    { onerror: () => {} }
  );
  await node(req, res, req.body);
}

/**
 * Services and libraries print diagnostics through `console`: IMAP server
 * replies, a JSON error quoting accounts.json, PDF parser warnings. Over HTTP
 * those end up in the service journal, so drop them all.
 */
function silenceConsole(): void {
  for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) {
    console[method] = () => {};
  }
}

export async function startHttpServer(env: NodeJS.ProcessEnv = process.env): Promise<Server> {
  const config = loadHttpConfig(env);
  silenceConsole();

  const imapService = new ImapService();
  const accountManager = new AccountManager();
  imapService.setAccountManager(accountManager);

  const server = createServer(
    createHttpApp(config, {
      imapService,
      accountManager,
      smtpService: new SmtpService(),
      spamService: new SpamService(),
    })
  );
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });
  return server;
}

// realpath: Node resolves symlinks in import.meta.url but not in argv[1].
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  // Never print an unexpected error: its message may quote mail or credentials.
  const die = (reason: string) => {
    process.stderr.write(`imap-mcp http: ${reason}\n`);
    process.exit(1);
  };
  process.on('uncaughtException', () => die('stopped after an unexpected error'));
  process.on('unhandledRejection', () => die('stopped after an unexpected error'));

  startHttpServer().then(
    () => process.stderr.write('imap-mcp http: started\n'),
    (error) => die(
      error instanceof HttpConfigError
        ? error.message
        : `failed to start (${(error as NodeJS.ErrnoException)?.code ?? 'unknown error'})`
    )
  );
}
