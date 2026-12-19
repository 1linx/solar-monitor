// web-push 4 ships no types (and @types/web-push is for v3). Only what this app uses.
declare module 'web-push' {
  export interface PushSubscription {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  }
  export interface RequestOptions {
    TTL?: number;
    urgency?: 'very-low' | 'low' | 'normal' | 'high';
    topic?: string;
    vapidDetails?: { subject: string; publicKey: string; privateKey: string };
    timeout?: number;
  }
  export interface SendResult {
    statusCode: number;
    body: string;
    headers: Record<string, string>;
  }
  export function sendNotification(sub: PushSubscription, payload?: string | Buffer | null, options?: RequestOptions): Promise<SendResult>;
  export function generateVAPIDKeys(): { publicKey: string; privateKey: string };
  export function generateRequestDetails(
    sub: PushSubscription,
    payload?: string | Buffer | null,
    options?: RequestOptions,
  ): { method: string; headers: Record<string, string | number>; body: Buffer; endpoint: string };
  export class WebPushError extends Error {
    statusCode: number;
    body: string;
    endpoint: string;
  }
}
