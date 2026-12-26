import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import dotenv from 'dotenv';
import { ImapService } from './services/imap-service.js';
import { AccountManager } from './services/account-manager.js';
import { SmtpService } from './services/smtp-service.js';
import { SpamService } from './services/spam-service.js';
import { registerTools } from './tools/index.js';
import { PACKAGE_VERSION } from './utils/version.js';

// Silence any package version output to stdout
const originalWrite = process.stdout.write.bind(process.stdout);
(process.stdout.write as any) = function(chunk: any, encoding?: any, callback?: any): boolean {
  // Only allow JSON-RPC messages through
  if (typeof chunk === 'string' && (chunk.startsWith('{') || chunk === '\n')) {
    return originalWrite(chunk, encoding, callback);
  }
  return true;
};

dotenv.config();

const imapService = new ImapService();
const accountManager = new AccountManager();
const smtpService = new SmtpService();
const spamService = new SpamService();

// Allow ImapService to auto-connect using stored credentials
imapService.setAccountManager(accountManager);

// serveStdio serves both the 2025-era initialize handshake and the 2026-07-28
// revision. It calls the factory for the connection (and once more for a
// discarded server/discover probe instance), so the services stay shared here.
serveStdio(() => {
  const server = new McpServer({
    name: 'imap-mcp-server',
    version: PACKAGE_VERSION,
  });
  registerTools(server, imapService, accountManager, smtpService, spamService);
  return server;
}, {
  onerror: (error) => console.error('Server error:', error),
});
console.error('IMAP MCP Server started');