import { request } from 'node:http';

const text = {
  immediate: '긴급 확인이 필요합니다.',
  daily: '일일 요약이 준비되었습니다.',
} as const;

type Kind = keyof typeof text;
export type TradingNotificationChannel = {
  port: number;
  recipient: string;
  approval?: {
    mode: 'synthetic';
    port: number;
    recipient: string;
    kinds: readonly Kind[];
  };
};

export type TradingNotificationDelivery = 'accepted' | 'rejected' | 'unknown' | 'unapproved';

export function approvedTradingNotificationTarget(
  channel: TradingNotificationChannel | undefined,
  kind: Kind,
) {
  if (!channel || !Object.hasOwn(text, kind)) return null;
  const { port, recipient, approval } = channel;
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    typeof recipient !== 'string' ||
    !/^synthetic-[a-z0-9-]{1,48}$/.test(recipient) ||
    approval?.mode !== 'synthetic' ||
    approval.port !== port ||
    approval.recipient !== recipient ||
    !Array.isArray(approval.kinds) ||
    !approval.kinds.includes(kind)
  )
    return null;
  return { port, recipient };
}

export async function sendTradingNotification(
  channel: TradingNotificationChannel | undefined,
  kind: Kind,
): Promise<TradingNotificationDelivery> {
  const target = approvedTradingNotificationTarget(channel, kind);
  if (!target) return 'unapproved';
  const { port, recipient } = target;
  const body = JSON.stringify({ recipient, text: text[kind] });
  return new Promise((resolve) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/notifications',
        method: 'POST',
        agent: false,
        signal: AbortSignal.timeout(1500),
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      },
      (response) => {
        response.on('error', () => resolve('unknown'));
        response.on('end', () => {
          const status = response.statusCode ?? 0;
          if (status === 202) resolve('accepted');
          else if (status >= 400 && status < 500 && status !== 408) resolve('rejected');
          else resolve('unknown');
        });
        response.resume();
      },
    );
    req.on('error', () => resolve('unknown'));
    req.end(body);
  });
}
