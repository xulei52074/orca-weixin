export class IlinkRateLimitError extends Error {
  readonly outcome: 'rate_limited'
  readonly retryAt: number
  attempts: number
  constructor(retryAt: number, attempts?: number)
}
export function retryDeadline(header: string | null, strikes: number, now?: number): number
export function isRateLimited(body: unknown): boolean
export function readIlinkSendBody(response: Response): Promise<string>
export function withIlinkCooldown<T>(
  dir: string, accountId: string | undefined, token: string, send: () => Promise<T>,
  ledgerKey: string | undefined, parts: number
): Promise<T>
