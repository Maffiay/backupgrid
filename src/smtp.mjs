import net from 'node:net';
import { parseRawEmail } from './parsers.mjs';

const MAX_MESSAGE_BYTES = 2 * 1024 * 1024; // 2 MB anti-DoS cap
const SOCKET_IDLE_MS = 15_000;

/**
 * Zero-dependency RFC 5321 TCP SMTP receiver for backup report emails.
 * Point Veeam, Proxmox VE/PBS, Synology Hyper Backup, TrueNAS, or cron mail directly at :2525.
 */
export function startSmtpSink({ host = '0.0.0.0', port = 2525, onMessage }) {
  const server = net.createServer((socket) => {
    socket.setTimeout(SOCKET_IDLE_MS);
    socket.setEncoding('utf8');

    let inData = false;
    let lineBuf = '';
    let mailFrom = '';
    let rcptTo = [];
    let dataLines = [];
    let dataBytes = 0;

    const send = (line) => {
      if (!socket.destroyed) socket.write(`${line}\r\n`);
    };

    send('220 backupgrid.local ESMTP BackupGrid Report Sink Ready');

    const resetTxn = () => {
      mailFrom = '';
      rcptTo = [];
      dataLines = [];
      dataBytes = 0;
      inData = false;
    };

    const handleLine = async (rawLine) => {
      if (inData) {
        if (rawLine === '.') {
          inData = false;
          const rawEmail = dataLines.join('\r\n');
          const parsed = parseRawEmail(rawEmail);
          const envelope = { mailFrom, rcptTo: [...rcptTo] };
          resetTxn();
          try {
            if (typeof onMessage === 'function') {
              await onMessage({ envelope, email: parsed, rawEmail });
            }
            send('250 2.0.0 OK: backup report queued and audited');
          } catch (err) {
            send(`451 4.3.0 Temporary processing error: ${(err && err.message) || 'unknown'}`);
          }
          return;
        }
        const unstuffed = rawLine.startsWith('..') ? rawLine.slice(1) : rawLine;
        dataBytes += Buffer.byteLength(unstuffed, 'utf8') + 2;
        if (dataBytes > MAX_MESSAGE_BYTES) {
          resetTxn();
          send('552 5.3.4 Message size exceeds 2MB limit');
          return;
        }
        dataLines.push(unstuffed);
        return;
      }

      const cmd = rawLine.trim();
      const upper = cmd.toUpperCase();
      if (upper.startsWith('EHLO')) {
        send('250-backupgrid.local Hello');
        send(`250-SIZE ${MAX_MESSAGE_BYTES}`);
        send('250 8BITMIME');
      } else if (upper.startsWith('HELO')) {
        send('250 backupgrid.local Hello');
      } else if (upper.startsWith('MAIL FROM:')) {
        mailFrom = cmd.slice(10).trim().replace(/^<|>$/g, '');
        rcptTo = [];
        send('250 2.1.0 Originator OK');
      } else if (upper.startsWith('RCPT TO:')) {
        const addr = cmd.slice(8).trim().replace(/^<|>$/g, '');
        if (addr) rcptTo.push(addr);
        send('250 2.1.5 Recipient OK');
      } else if (upper === 'DATA') {
        inData = true;
        dataLines = [];
        dataBytes = 0;
        send('354 Start mail input; end with <CRLF>.<CRLF>');
      } else if (upper === 'RSET') {
        resetTxn();
        send('250 2.0.0 Reset OK');
      } else if (upper === 'NOOP') {
        send('250 2.0.0 OK');
      } else if (upper === 'QUIT') {
        send('221 2.0.0 Bye');
        socket.end();
      } else {
        send('500 5.5.1 Unrecognized command');
      }
    };

    let chain = Promise.resolve();
    socket.on('data', (chunk) => {
      lineBuf += chunk;
      let idx;
      while ((idx = lineBuf.indexOf('\n')) >= 0) {
        const line = lineBuf.slice(0, idx).replace(/\r$/, '');
        lineBuf = lineBuf.slice(idx + 1);
        chain = chain.then(() => handleLine(line));
      }
    });

    socket.on('timeout', () => {
      send('421 4.4.2 Idle timeout');
      socket.destroy();
    });

    socket.on('error', () => {
      socket.destroy();
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({
        server,
        host: typeof addr === 'object' && addr ? addr.address : host,
        port: typeof addr === 'object' && addr ? addr.port : port,
        close: () => new Promise((res) => server.close(() => res()))
      });
    });
  });
}
