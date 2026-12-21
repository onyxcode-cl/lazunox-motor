import type { NamedError } from "@opencode-ai/core/util/error"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Cause, Clock, Duration, Effect, Schedule } from "effect"
import { iife } from "@/util/iife"
import { isRecord } from "@/util/record"

export type Err = ReturnType<NamedError["toObject"]>

export const GO_UPSELL_MESSAGE = "Free usage exceeded, subscribe to Go"
export const GO_UPSELL_URL = "https://opencode.ai/go"
export type RetryReason = "free_tier_limit" | "account_rate_limit" | (string & {})

export type Retryable = {
  message: string
  action?: {
    reason: RetryReason
    provider: string
    title: string
    message: string
    label: string
    link?: string
  }
}

export const RETRY_INITIAL_DELAY = 2000
export const RETRY_BACKOFF_FACTOR = 2
export const RETRY_JITTER_FACTOR = 0.25
export const RETRY_MAX_DELAY_NO_HEADERS = 30_000 // 30 seconds
export const RETRY_MAX_DELAY = 2_147_483_647 // max 32-bit signed integer for setTimeout
export const RETRY_MAX_RETRIES = 5
export const RETRY_MAX_WAIT = 60_000

/** One allowance per processor step, including its optional fallback. Only scheduled sleeps count. */
export function budget() {
  return { retries: 0, wait: 0 }
}

const RETRYABLE_MESSAGE_PATTERNS = [
  /\b(?:429|500|502|503|504|524)\b/i,
  /rate increased too quickly|rate limit|rate-limit|rate_limit|too many requests/i,
  /overloaded|service unavailable|service_unavailable|service-unavailable|internal error|internal_error|internal server error|server error|server_error|server-error|provider returned error|provider_returned_error|provider-returned-error/i,
  /terminated|fetch failed|failed to fetch|network[-_\s]error|upstream connect|connection error|connection refused|connection lost|socket connection was closed|socket hang up|reset before headers|getaddrinfo|enotfound|eai_again|econnrefused|econnreset|etimedout/i,
  /^timeout$|\b(?:request|response|connection|network|stream|read) (?:timeout|timed out|time out)\b/i,
  /try your request again|retry your request|resource exhausted|resource_exhausted/i,
  /\btry again (?:later|in\b)|\b(?:currently|temporarily) at capacity\b/i,
]

export function delay(attempt: number, error?: SessionV1.APIError, random = Math.random(), now = Date.now()) {
  const hint = error && retryAfter(error, now)
  if (hint !== undefined) return Math.min(hint, RETRY_MAX_DELAY)
  return Math.min(
    exponential(attempt, random),
    error?.data.responseHeaders ? RETRY_MAX_DELAY : RETRY_MAX_DELAY_NO_HEADERS,
  )
}

function header(headers: Record<string, string>, name: string) {
  return headers[name] ?? Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1]
}

function retryAfter(error: SessionV1.APIError, now: number) {
  const headers = error.data.responseHeaders
  if (!headers) return
  const numeric = /^\d+(?:\.\d+)?$/
  const ms = header(headers, "retry-after-ms")?.trim() ?? ""
  if (numeric.test(ms)) return Math.ceil(Number(ms))
  const value = header(headers, "retry-after")?.trim() ?? ""
  if (numeric.test(value)) return Math.ceil(Number(value) * 1000)
  if (!/^[A-Za-z]{3}/.test(value)) return
  const date = Date.parse(value) - now
  if (Number.isFinite(date) && date > 0) return Math.ceil(date)
}

/** Una pausa de cuota requiere una indicación explícita. Nunca se infiere de la espera aleatoria de red. */
export function quotaDelay(error: Err, now: number) {
  if (!SessionV1.APIError.isInstance(error) || error.data.statusCode !== 429 || !isQuota(error)) return
  const ms = retryAfter(error, now)
  if (ms !== undefined && Number.isFinite(ms) && ms > 0) return Math.min(ms, RETRY_MAX_DELAY)
}

/** Quota exhaustion is terminal even when an SDK marks every HTTP 429 as retryable. */
export function isQuota(error: Err) {
  if (SessionV1.ContextOverflowError.isInstance(error)) return false
  if (SessionV1.APIError.isInstance(error) && error.data.statusCode === 401) return false
  if (SessionV1.APIError.isInstance(error) && error.data.statusCode === 402) return true
  const text = isRecord(error.data)
    ? [error.name, error.data.message, error.data.responseBody].filter((value) => typeof value === "string").join("\n")
    : error.name
  if (
    /insufficient[_\s-]quota|exceeded your current quota|billing|credit balance|out of credits|insufficient credits|GoUsageLimitError|FreeUsageLimitError|free usage exceeded|subscription quota exceeded/i.test(
      text,
    )
  )
    return true
  return (
    /resource[_\s-]exhausted/i.test(text) &&
    /daily|monthly|per[ _-]?(?:day|month)|requestsperday|tokensperday|requestspermonth|tokenspermonth/i.test(text)
  )
}

function exponential(attempt: number, random: number) {
  const base = RETRY_INITIAL_DELAY * Math.pow(RETRY_BACKOFF_FACTOR, attempt - 1)
  return Math.ceil(base + base * RETRY_JITTER_FACTOR * random)
}

export function retryable(error: Err, provider: string) {
  // context overflow errors should not be retried
  if (SessionV1.ContextOverflowError.isInstance(error)) return undefined
  if (SessionV1.APIError.isInstance(error)) {
    const status = error.data.statusCode
    if (status === 401 || (status === 403 && !isQuota(error))) return undefined
    const headers = error.data.responseHeaders
    if (headers && header(headers, "x-should-retry")?.trim().toLowerCase() === "false" && !isQuota(error))
      return undefined
    // Some SDKs omit the retry flag for 429/5xx. Policy still checks quota and wait length.
    if (
      !error.data.isRetryable &&
      !isQuota(error) &&
      status !== 429 &&
      !(status !== undefined && status >= 500) &&
      !matchesRetryableMessage(error.data.message) &&
      !matchesRetryableMessage(error.data.responseBody)
    )
      return undefined
    if (error.data.responseBody?.includes("FreeUsageLimitError")) {
      return {
        message: GO_UPSELL_MESSAGE,
        action: {
          reason: "free_tier_limit",
          provider,
          title: "Free limit reached",
          message: "Subscribe to OpenCode Go for reliable access to the best open-source models for $10/month.",
          label: "subscribe",
          link: GO_UPSELL_URL,
        },
      }
    }
    if (error.data.responseBody?.includes("GoUsageLimitError")) {
      const body = parseJSON(error.data.responseBody)
      const workspace = str(body?.metadata?.workspace)
      const limitName = str(body?.metadata?.limitName)
      const retryAfter = num(error.data.responseHeaders?.["retry-after"])
      const resetIn = iife(() => {
        if (retryAfter === undefined) return ""
        const seconds = Math.max(0, Math.ceil(retryAfter))
        const days = Math.floor(seconds / 86_400)
        const hours = Math.floor((seconds % 86_400) / 3_600)
        const minutes = Math.ceil((seconds % 3_600) / 60)
        const unit = (value: number, name: string) => `${value} ${name}${value === 1 ? "" : "s"}`

        if (days > 0) return hours > 0 ? `${unit(days, "day")} ${unit(hours, "hour")}` : unit(days, "day")
        if (hours > 0) return minutes > 0 ? `${unit(hours, "hour")} ${unit(minutes, "minute")}` : unit(hours, "hour")
        return minutes > 0 ? unit(minutes, "minute") : "less than a minute"
      })

      const message = `${limitName ? `${limitName} usage limit` : "Usage limit"} reached. It will reset in ${resetIn}. To continue using this model now, enable usage from your available balance`

      const link = `https://opencode.ai/workspace/${workspace}/go`
      return {
        message: `${message} - ${link}`,
        action: {
          reason: "account_rate_limit",
          provider,
          title: "Go limit reached",
          message,
          label: "open settings",
          link,
        },
      }
    }
    return { message: error.data.message.includes("Overloaded") ? "Provider is overloaded" : error.data.message }
  }

  const message = isRecord(error.data) ? error.data.message : undefined
  if (typeof message !== "string") return undefined
  const lower = message.toLowerCase()
  if (isQuota(error)) return { message }
  if (lower.includes("too_many_requests")) return { message: "Too Many Requests" }
  if (lower.includes("exhausted") || lower.includes("unavailable")) return { message: "Provider is overloaded" }
  if (matchesRetryableMessage(message)) return { message }
  return undefined
}

function matchesRetryableMessage(value: unknown) {
  return typeof value === "string" && RETRYABLE_MESSAGE_PATTERNS.some((pattern) => pattern.test(value))
}

function str(value: unknown) {
  if (value === undefined || value === null) return ""
  return String(value)
}

function num(value: unknown) {
  const parsed = Number.parseFloat(str(value))
  if (Number.isNaN(parsed)) return undefined
  return parsed
}

function parseJSON(value: unknown) {
  return iife(() => {
    try {
      if (typeof value !== "string") return undefined
      return JSON.parse(value)
    } catch {
      return undefined
    }
  })
}

export function policy(opts: {
  provider: string
  budget?: ReturnType<typeof budget>
  parse: (error: unknown) => Err
  /** Lazunox (6.10): si devuelve true, no se reintenta (p. ej. cuota agotada con un modelo de respaldo disponible). */
  stop?: (error: Err) => boolean
  set: (input: { attempt: number; message: string; action?: Retryable["action"]; next: number }) => Effect.Effect<void>
}) {
  return Schedule.fromStepWithMetadata(
    Effect.sync(() => {
      const shared = opts.budget ?? budget()
      return (meta: Schedule.InputMetadata<unknown>) => {
        const error = opts.parse(meta.input)
        const retry = retryable(error, opts.provider)
        if (!retry) return Cause.done(meta.attempt)
        if (opts.stop?.(error)) return Cause.done(meta.attempt)
        return Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const wait = delay(meta.attempt, SessionV1.APIError.isInstance(error) ? error : undefined, Math.random(), now)
          const quota = isQuota(error)
          if (quota || shared.wait + wait > RETRY_MAX_WAIT) {
            const hint = SessionV1.APIError.isInstance(error) ? retryAfter(error, now) : undefined
            const reset =
              hint !== undefined && hint > 0 && now + hint <= 8_640_000_000_000_000
                ? ` Retry after ${new Date(now + hint).toISOString()}.`
                : ""
            return yield* Effect.fail(
              terminalError(error, {
                message: quota
                  ? retry.message
                  : `${SessionV1.APIError.isInstance(error) ? error.data.message : retry.message}. Automatic retry stopped because the cumulative wait exceeds 60 seconds.${reset}`,
                action: retry.action,
              }),
            )
          }
          if (shared.retries >= RETRY_MAX_RETRIES) return yield* Cause.done(meta.attempt)
          shared.wait += wait
          shared.retries++
          yield* opts.set({
            attempt: shared.retries,
            message: retry.message,
            action: retry.action,
            next: now + wait,
          })
          return [meta.attempt, Duration.millis(wait)] as [number, Duration.Duration]
        })
      }
    }),
  )
}

export function terminalError(error: Err, reason: Retryable) {
  return new SessionV1.APIError({
    ...(SessionV1.APIError.isInstance(error) ? error.data : {}),
    ...reason,
    isRetryable: false,
  }).toObject()
}

export * as SessionRetry from "./retry"
