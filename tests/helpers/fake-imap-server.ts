import net from 'net';
import type { AddressInfo } from 'net';

/**
 * A scripted IMAP server on loopback, just large enough to drive the real
 * imapflow client. It enforces what matters for access-mode tests: writes are
 * refused while the mailbox is open via EXAMINE. Every mailbox holds one
 * message, UID 1, whose subject is `in <mailbox>`.
 */
export async function startFakeImapServer() {
  /** Commands received, as "VERB args" with the tag removed. */
  const commands: string[] = [];
  const sockets = new Set<net.Socket>();
  let connections = 0;

  const server = net.createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});

    let selected = '';
    let readOnly = false;
    let buffer = '';
    const send = (line: string) => socket.write(`${line}\r\n`);
    send('* OK [CAPABILITY IMAP4rev1 MOVE UIDPLUS] ready');

    const handle = (line: string) => {
      const [tag, ...words] = line.split(' ');
      const command = words.join(' ');
      const verb = (words[0] === 'UID' ? `UID ${words[1]}` : words[0]).toUpperCase();
      commands.push(command);

      const mailbox = (words[1] ?? '').replace(/"/g, '');
      switch (verb) {
        case 'SELECT':
        case 'EXAMINE':
          selected = mailbox;
          readOnly = verb === 'EXAMINE';
          send('* FLAGS (\\Seen \\Deleted)');
          send(`* OK [PERMANENTFLAGS (${readOnly ? '' : '\\Seen \\Deleted'})] ok`);
          send('* 1 EXISTS');
          send('* OK [UIDVALIDITY 1] ok');
          send('* OK [UIDNEXT 2] ok');
          send(`${tag} OK [${readOnly ? 'READ-ONLY' : 'READ-WRITE'}] done`);
          return;
        case 'LIST':
          if (words[2] === '""') {
            // Asks for the hierarchy delimiter and namespace root only.
            send('* LIST (\\Noselect) "/" ""');
            break;
          }
          for (const name of ['INBOX', 'Other', 'Trash']) {
            if (['*', name].includes((words[2] ?? '').replace(/^"(.+)"$/, '$1'))) {
              send(`* LIST (${name === 'Trash' ? '\\Trash' : ''}) "/" ${name}`);
            }
          }
          break;
        case 'STATUS':
          send(`* STATUS ${mailbox} (MESSAGES 1 RECENT 0 UNSEEN 1 UIDNEXT 2 UIDVALIDITY 1)`);
          break;
        case 'UID SEARCH':
          send('* SEARCH 1');
          break;
        case 'UID FETCH':
        case 'FETCH': {
          const source = `Subject: in ${selected}\r\nMessage-ID: <1@example.com>\r\n\r\nbody`;
          send(
            `* 1 FETCH (UID 1 FLAGS () INTERNALDATE "01-Jan-2026 00:00:00 +0000" ` +
            `ENVELOPE (NIL "in ${selected}" NIL NIL NIL NIL NIL NIL NIL "<1@example.com>")` +
            (/BODY/i.test(command) ? ` BODY[] {${source.length}}\r\n${source})` : ')')
          );
          break;
        }
        case 'UID STORE':
        case 'UID MOVE':
        case 'UID EXPUNGE':
          if (readOnly) {
            send(`${tag} NO mailbox is read-only`);
            return;
          }
          break;
        case 'LOGOUT':
          send('* BYE');
          send(`${tag} OK done`);
          socket.end();
          return;
      }
      send(`${tag} OK done`);
    };

    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      let end: number;
      while ((end = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        handle(line);
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    commands,
    port: (server.address() as AddressInfo).port,
    connectionCount: () => connections,
    /** Mailbox-opening commands only, e.g. ["EXAMINE INBOX", "SELECT INBOX"]. */
    opened: () => commands.filter((c) => /^(SELECT|EXAMINE) /.test(c)),
    dropConnections: () => sockets.forEach((s) => s.destroy()),
    close: () => new Promise<void>((resolve) => {
      sockets.forEach((s) => s.destroy());
      server.close(() => resolve());
    }),
  };
}
