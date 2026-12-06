import { z } from "zod";
import { SecretScanner } from "../guardrails/types/SecretScanner";
import type { ProviderId } from "./ProviderSettings";
import { waitWithCancellation } from "../utils/Cancellation";

export type ProviderErrorType =
    | "AUTHENTICATION_ERROR"
    | "PERMISSION_DENIED"
    | "MODEL_UNAVAILABLE"
    | "RATE_LIMITED"
    | "QUOTA_EXCEEDED"
    | "CONTEXT_LIMIT_EXCEEDED"
    | "TIMEOUT"
    | "CANCELLED"
    | "MALFORMED_RESPONSE"
    | "LLM_GENERATION_FAILED";

export interface NormalizedProviderError {
    type: ProviderErrorType;
    message: string;
    retryable: boolean;
    retryAfterMs?: number;
}

export interface RetryOptions {
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BASE_DELAY_MS = 250;
const DEFAULT_MAX_DELAY_MS = 5_000;
const MAX_DISCOVERED_MODELS = 500;

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
    if (signal?.aborted) {
        return true;
    }
    if (!error || typeof error !== "object") {
        return false;
    }
    const candidate = error as { name?: unknown; code?: unknown; message?: unknown };
    return (
        candidate.name === "AbortError" ||
        candidate.name === "APIUserAbortError" ||
        candidate.code === "ABORT_ERR" ||
        /aborted|cancelled|canceled/i.test(String(candidate.message ?? ""))
    );
}

function extractStatus(error: unknown): number | undefined {
    if (!error || typeof error !== "object") {
        return undefined;
    }
    const candidate = error as {
        status?: unknown;
        statusCode?: unknown;
        response?: { status?: unknown };
    };
    for (const raw of [
        candidate.status,
        candidate.statusCode,
        candidate.response?.status,
    ]) {
        if (typeof raw === "number" && Number.isInteger(raw)) {
            return raw;
        }
    }
    return undefined;
}

function extractRetryAfterMs(error: unknown): number | undefined {
    if (!error || typeof error !== "object") {
        return undefined;
    }
    const candidate = error as {
        headers?: { get?: (name: string) => string | null } | Record<string, string | undefined>;
    };
    const headers = candidate.headers;
    if (!headers) {
        return undefined;
    }
    const raw =
        typeof headers.get === "function"
            ? headers.get("retry-after")
            : (headers as Record<string, string | undefined>)["retry-after"] ??
              (headers as Record<string, string | undefined>)["Retry-After"];
    if (!raw) {
        return undefined;
    }
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.round(seconds * 1000);
    }
    const dateMs = Date.parse(raw);
    if (Number.isFinite(dateMs)) {
        return Math.max(0, dateMs - Date.now());
    }
    return undefined;
}

export function normalizeProviderError(
    provider: ProviderId,
    error: unknown,
    signal?: AbortSignal,
): NormalizedProviderError {
    if (isAbortError(error, signal)) {
        return {
            type: "CANCELLED",
            message: `${provider} request cancelled.`,
            retryable: false,
        };
    }
    const rawMessage =
        error instanceof Error ? error.message : String(error ?? "Unknown error");
    const safeMessage = SecretScanner.redact(rawMessage).slice(0, 1000);
    const status = extractStatus(error);
    const retryAfterMs = extractRetryAfterMs(error);

    if (status === 401 || /invalid api key|unauthorized|authentication/i.test(safeMessage)) {
        return {
            type: "AUTHENTICATION_ERROR",
            message: `${provider} authentication failed: ${safeMessage}`,
            retryable: false,
        };
    }
    if (status === 403 || /permission denied|forbidden/i.test(safeMessage)) {
        return {
            type: "PERMISSION_DENIED",
            message: `${provider} access denied: ${safeMessage}`,
            retryable: false,
        };
    }
    if (
        status === 404 ||
        /model.*not found|does not exist|unavailable model/i.test(safeMessage)
    ) {
        return {
            type: "MODEL_UNAVAILABLE",
            message: `${provider} model unavailable: ${safeMessage}`,
            retryable: false,
        };
    }
    if (/quota|insufficient_quota|billing|credit balance/i.test(safeMessage)) {
        return {
            type: "QUOTA_EXCEEDED",
            message: `${provider} quota exceeded: ${safeMessage}`,
            retryable: false,
        };
    }
    if (status === 429 || /rate limit|too many requests/i.test(safeMessage)) {
        return {
            type: "RATE_LIMITED",
            message: `${provider} rate limit reached: ${safeMessage}`,
            retryable: true,
            retryAfterMs,
        };
    }
    if (
        /context length|maximum context|too many tokens|prompt is too long|token limit/i.test(
            safeMessage,
        )
    ) {
        return {
            type: "CONTEXT_LIMIT_EXCEEDED",
            message: `${provider} context limit exceeded: ${safeMessage}`,
            retryable: false,
        };
    }
    if (
        status === 408 ||
        status === 504 ||
        /timed out|timeout|ETIMEDOUT/i.test(safeMessage)
    ) {
        return {
            type: "TIMEOUT",
            message: `${provider} request timed out: ${safeMessage}`,
            retryable: true,
            retryAfterMs,
        };
    }
    if (/malformed|invalid json|incomplete .*call|must be a JSON object/i.test(safeMessage)) {
        return {
            type: "MALFORMED_RESPONSE",
            message: `${provider} returned a malformed response: ${safeMessage}`,
            retryable: false,
        };
    }
    const retryable =
        (status !== undefined && [500, 502, 503, 529].includes(status)) ||
        /overloaded|temporarily unavailable|ECONNRESET|ECONNREFUSED|socket hang up/i.test(
            safeMessage,
        );
    return {
        type: "LLM_GENERATION_FAILED",
        message: `${provider} generation failed: ${safeMessage}`,
        retryable,
        retryAfterMs,
    };
}

export async function sleepWithAbort(
    ms: number,
    signal?: AbortSignal,
): Promise<void> {
    signal?.throwIfAborted();
    if (ms <= 0) {
        return;
    }
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(
                signal?.reason instanceof Error
                    ? signal.reason
                    : new Error("Request cancelled."),
            );
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

/** Retry only transient provider errors before any output has been emitted. */
export async function withBoundedRetry<T>(
    provider: ProviderId,
    operation: () => Promise<T>,
    options: {
        signal?: AbortSignal;
        canRetry?: () => boolean;
        retry?: RetryOptions;
    } = {},
): Promise<T> {
    const maxRetries = options.retry?.maxRetries ?? DEFAULT_MAX_RETRIES;
    const baseDelayMs = options.retry?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    const maxDelayMs = options.retry?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    const sleep = options.retry?.sleep ?? sleepWithAbort;

    for (let attempt = 0; ; attempt++) {
        options.signal?.throwIfAborted();
        try {
            return await waitWithCancellation(operation(), options.signal);
        } catch (error) {
            const normalized = normalizeProviderError(
                provider,
                error,
                options.signal,
            );
            const allowed =
                normalized.retryable &&
                attempt < maxRetries &&
                (options.canRetry ? options.canRetry() : true) &&
                !options.signal?.aborted;
            if (!allowed) {
                throw error;
            }
            const delay = Math.min(
                maxDelayMs,
                normalized.retryAfterMs ?? baseDelayMs * 2 ** attempt,
            );
            await sleep(delay, options.signal);
        }
    }
}

const jsonObjectSchema = z.record(z.string(), z.unknown());

/** Assemble and validate a tool call's JSON argument object before dispatch. */
export function parseToolArguments(
    raw: string,
    toolName: string,
): Record<string, unknown> {
    const trimmed = raw.trim();
    if (!trimmed) {
        return {};
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(trimmed);
    } catch {
        throw new Error(
            `Malformed JSON arguments for tool ${toolName}; no tools were executed.`,
        );
    }
    const validated = jsonObjectSchema.safeParse(parsed);
    if (!validated.success) {
        throw new Error(
            `Tool arguments for ${toolName} must be a JSON object; no tools were executed.`,
        );
    }
    return validated.data;
}

const modelIdSchema = z.string().trim().min(1).max(200);

/** Validate and bound model IDs returned from provider model-list endpoints. */
export function validateDiscoveredModelIds(rawIds: unknown[]): string[] {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawIds) {
        const parsed = modelIdSchema.safeParse(raw);
        if (!parsed.success) {
            throw new Error("Provider model discovery returned an invalid model ID.");
        }
        if (!seen.has(parsed.data)) {
            seen.add(parsed.data);
            ids.push(parsed.data);
        }
        if (ids.length >= MAX_DISCOVERED_MODELS) {
            break;
        }
    }
    return ids;
}
