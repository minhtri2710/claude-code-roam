/**
 * Guards against requests silently moving from Claude plan limits to
 * pay-as-you-go usage credits (formerly "extra usage").
 */

import { envFlagEnabled } from "./env.ts";

export const ALLOW_USAGE_CREDITS_ENV = "PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS";

/** Claude Code's `rate_limit_event.rate_limit_info`, as far as this extension relies on it. */
export interface RateLimitInfo {
  status?: string;
  rateLimitType?: string;
  resetsAt?: number;
  isUsingOverage?: boolean;
  overageStatus?: string;
  overageDisabledReason?: string;
  [key: string]: unknown;
}

// Anthropic rejects or reroutes requests with these words when the plan does not
// cover them. Every message we produce contains "billing" so Pi's retry
// classifier treats it as a non-retryable account error.
const BILLING =
  /usage ?credit|extra ?usage|out of credits|credits are exhausted|add ?credits|credit ?balance|insufficient ?(?:balance|funds)|budget ?exceeded|spend(?:ing)? ?(?:limit|cap)|zero credit|overage not provisioned|org cap reached/u;

/** The message in lower case with JSON escapes such as \n, spaces, _, : and dashes as one space. */
function plainText(message: string): string {
  return message
    .replace(/(?<!\\)\\+(?:[nrt]|u[0-9a-f]{4})/giu, " ")
    .toLowerCase()
    .replace(/[\s_:\u2010-\u2015-]+/gu, " ");
}

export function usageCreditsAllowed(env: Record<string, string | undefined>): boolean {
  return envFlagEnabled(env[ALLOW_USAGE_CREDITS_ENV]);
}

export function usageCreditsChargeError(info: RateLimitInfo): Error {
  return new Error(
    "Claude Code billing: this request was charged to Claude usage credits instead of your plan limits " +
      `(rate limit status ${info.status ?? "unknown"}${info.rateLimitType ? `, ${info.rateLimitType}` : ""}). ` +
      "Pi stopped so further requests are not charged. To stay on plan limits only, turn off usage credits at " +
      `claude.ai/settings/usage. To allow usage credits, set ${ALLOW_USAGE_CREDITS_ENV}=1.`,
  );
}

/** Rewrite a rejection over usage credits, a spend limit or a credit balance into an actionable, non-retryable error. */
export function describeUsageCreditsRejection(message: string): string | undefined {
  if (!BILLING.test(plainText(message))) return undefined;
  return (
    "Claude Code billing: Anthropic did not accept this request on your Claude plan limits. This happens when " +
    "your plan limit or spend limit is used up, when your credit balance is too low, when the request needs usage " +
    "credits, or when Anthropic classifies it as third-party app usage. Pi will not retry it. Original error: " +
    message
  );
}
