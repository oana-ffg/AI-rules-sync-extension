import { createHash, randomUUID } from 'node:crypto';
// The bare module name allows VS Code's extension host to apply its proxy settings.
import { request } from 'https';
import { solveProof } from './reportProof';

const INTAKE_URL = 'https://issue-intake.firefungames.workers.dev';
export const OWNER_TOKEN_SECRET_KEY = 'agentRulesSync.issueIntakeOwnerToken';
const OWNER_TOKEN_PATTERN = /^[\x21-\x7e]+$/;
const PROJECT = 'ai-rules-sync-extension';
const MAX_BODY_BYTES = 65_536;
const MAX_LOG_BYTES = 50_000;
const RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;
const HTTP_TIMEOUT_MS = 30_000;
const CHALLENGE_LIFETIME_MS = 300_000;
// Match the intake's plain ASCII address validation.
const EMAIL = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

type Draft = { summary?: unknown; message?: unknown; replyTo?: unknown; includeLogs?: unknown };
type Report = {
    project: typeof PROJECT;
    appVersion: string;
    os: string;
    summary?: string;
    message: string;
    replyTo?: string;
    includeLogs: boolean;
    logs?: string;
};

type Challenge = { token: string; difficulty: number; expiresAt: number };

type Response = {
    status: number;
    retryAfter?: string;
    date?: string;
    body: Record<string, unknown> | null;
};

type Transport = (route: '/v1/challenge' | '/v1/reports', signal: AbortSignal, body?: string, authorization?: string) => Promise<Response>;
export type OwnerTokenLookup =
    | { status: 'absent' }
    | { status: 'present'; token: string }
    | { status: 'failed' };
type OwnerTokenProvider = () => Promise<OwnerTokenLookup> | OwnerTokenLookup;

type FailureOptions = { retryAt?: number; blocked?: boolean; deliveryUncertain?: boolean };

export type ReportResult =
    | { ok: true; reportId: string }
    | ({ ok: false; message: string } & FailureOptions);

type Attempt = {
    id: string;
    firstSentAt?: number;
    retryAt?: number;
    conflict?: boolean;
    deliveryUncertain?: boolean;
};

export function prepareReport(draft: Draft, appVersion: string, os: string, diagnostics: string): Report {
    const summary = typeof draft.summary === 'string' ? draft.summary.trim() : '';
    const replyTo = typeof draft.replyTo === 'string' ? draft.replyTo.trim() : '';
    const includeLogs = draft.includeLogs === true;
    return {
        project: PROJECT,
        appVersion: appVersion.trim().replace(/^[vV]/, '').trim(),
        os: os.trim(),
        summary: summary || undefined,
        message: typeof draft.message === 'string' ? draft.message.trim() : '',
        replyTo: replyTo || undefined,
        includeLogs,
        logs: includeLogs ? diagnostics : undefined
    };
}

function validate(report: Report): string | undefined {
    const { appVersion, os, summary = '', message, replyTo = '', logs } = report;
    if (!appVersion || appVersion.length > 64 || os.length > 120 || /[\r\n]/.test(appVersion + os)) {
        return 'The extension version or operating system could not be included.';
    }
    if (summary.length > 160 || /[\r\n]/.test(summary)) return 'Use one line of up to 160 characters for the summary.';
    if (!message || message.length > 4000) return 'Enter a description between 1 and 4,000 characters.';
    if (replyTo && (replyTo.length > 254 || !EMAIL.test(replyTo) || replyTo.indexOf('@') > 64)) {
        return 'Enter a single valid reply email address or leave it blank.';
    }
    if (logs !== undefined && Buffer.byteLength(logs, 'utf8') > MAX_LOG_BYTES) {
        return 'The diagnostics are too large. Turn off Include diagnostic logs to submit.';
    }
}

export function serializeReport(report: Report, reportId: string, challengeToken: string, challengeNonce: string): string {
    return JSON.stringify({ reportId, challengeToken, challengeNonce, ...report });
}

function bodyTooLarge(body: string): boolean {
    return Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES;
}

function readChallenge(response: Response, now: number): Challenge | undefined {
    if (!response.body) return undefined;
    const { token, difficulty, expiresAt } = response.body;
    if (typeof token !== 'string' || !token.trim() || typeof difficulty !== 'number' ||
        !Number.isInteger(difficulty) || difficulty < 0 || difficulty > 24 ||
        typeof expiresAt !== 'string') return undefined;
    const expiry = Date.parse(expiresAt);
    if (!Number.isFinite(expiry)) return undefined;
    // Convert server expiry to a local deadline, even when the machines' clocks disagree.
    // If a proxy strips Date, the service still rejects an expired challenge.
    const serverTime = Date.parse(response.date ?? '');
    const remaining = Number.isFinite(serverTime) ? Math.min(CHALLENGE_LIFETIME_MS, expiry - serverTime) : CHALLENGE_LIFETIME_MS;
    return { token, difficulty, expiresAt: now + remaining };
}

function retryTime(response: Response, now: number): number | undefined {
    const header = response.retryAfter?.trim();
    let retryAt: number | undefined;
    if (header && /^\d+$/.test(header)) {
        retryAt = now + Number(header) * 1000;
    } else if (header) {
        const serverTime = Date.parse(response.date ?? '');
        const waitUntil = Date.parse(header);
        retryAt = Number.isFinite(serverTime) ? now + waitUntil - serverTime : waitUntil;
    }
    if (retryAt !== undefined && Number.isFinite(retryAt) && retryAt <= 8.64e15) {
        return Math.max(now, retryAt);
    }
    const seconds = response.body?.retryAfterSeconds;
    if (typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds >= 0) {
        retryAt = now + seconds * 1000;
        if (retryAt <= 8.64e15) return retryAt;
    }
}

function failure(message: string, options?: FailureOptions): ReportResult {
    return { ok: false, message, ...options };
}

const TOO_LARGE = 'The report is too large. Shorten the description or turn off Include diagnostic logs.';
const UNAVAILABLE = 'The report service is unavailable. Try again later with the same details.';
const INVALID_CHALLENGE = 'The security challenge expired or was rejected. Try again.';
const EXPIRED = 'The retry window has ended and the previous delivery outcome is unknown. Use Copy Report or Open GitHub Issues.';
const CONFLICT = 'The report ID belongs to an unresolved attempt with different details. Restore the original details or edit this report to submit it separately.';

function reportKey(report: Report): string {
    return createHash('sha256').update(JSON.stringify(report)).digest('hex');
}

export class IssueReporter {
    // Keep retry identity in this extension host, including across panel closes, without persisting form data.
    private readonly attempts = new Map<string, Attempt>();
    private rateLimitedUntil = 0;

    constructor(
        private readonly transport: Transport = sendRequest,
        private readonly proof = solveProof,
        private readonly now = Date.now,
        private readonly ownerToken?: OwnerTokenProvider
    ) {}

    private attemptFor(key: string): Attempt {
        let attempt = this.attempts.get(key);
        if (!attempt) {
            attempt = { id: randomUUID() };
            this.attempts.set(key, attempt);
        }
        return attempt;
    }

    copyText(report: Report): string {
        return [
            `Project: ${report.project}`,
            `Version: ${report.appVersion}`,
            `OS: ${report.os}`,
            `Report ID: ${this.attemptFor(reportKey(report)).id}`,
            ...(report.summary ? [`Summary: ${report.summary}`] : []),
            '',
            report.message
        ].join('\n');
    }

    private canAttempt(attempt: Attempt): ReportResult | undefined {
        const now = this.now();
        if (attempt.firstSentAt !== undefined && now >= attempt.firstSentAt + RETRY_WINDOW_MS) {
            return failure(EXPIRED, { blocked: true, deliveryUncertain: true });
        }
        if (attempt.conflict) return failure(CONFLICT, { blocked: true });
        const retryAt = Math.max(this.rateLimitedUntil, attempt.retryAt ?? 0);
        if (retryAt > now) return failure('Please wait before retrying.', { retryAt, deliveryUncertain: attempt.deliveryUncertain });
    }

    private handleFailure(response: Response, attempt: Attempt, sent = false): ReportResult {
        const now = this.now();
        const retryAt = retryTime(response, now);
        const { status, body } = response;
        if (status === 409 && body?.error === 'report_pending') {
            attempt.retryAt = retryAt;
            attempt.deliveryUncertain = true;
            return failure('Your report is still being delivered. Retry with the same details when available.', { retryAt, deliveryUncertain: true });
        }
        if (status === 409 && body?.error === 'report_id_conflict') {
            attempt.conflict = true;
            return failure(CONFLICT, { blocked: true });
        }
        if (status === 413) return failure(TOO_LARGE);
        if (status === 429 && body?.error === 'duplicate_report') {
            attempt.retryAt = retryAt;
            return failure('An identical report was recently submitted or is still being delivered.', { retryAt });
        }
        if (status === 429) {
            this.rateLimitedUntil = retryAt ?? now + 60_000;
            return failure('The report service is rate limiting submissions.', {
                retryAt: this.rateLimitedUntil,
                deliveryUncertain: attempt.deliveryUncertain
            });
        }
        if (status === 502 || status === 503) {
            attempt.retryAt = status === 502 ? Math.max(retryAt ?? 0, now + 30_000) : retryAt;
            attempt.deliveryUncertain ||= sent;
            const message = status === 502 && sent
                ? 'The report service could not confirm delivery. Try again with the same details.'
                : UNAVAILABLE;
            return failure(message, { retryAt: attempt.retryAt, deliveryUncertain: attempt.deliveryUncertain });
        }
        if (status === 400 && (body?.error === 'invalid_report' || body?.error === 'invalid_json')) {
            return failure('The report service rejected the report format. Check the form and try again.');
        }
        if (status === 401) {
            return failure('The local reporter token was rejected by the report service.');
        }
        if (status === 415) return failure('The report service rejected the JSON request. Use the fallback controls to report the issue.');
        attempt.deliveryUncertain ||= sent;
        return failure(UNAVAILABLE, { deliveryUncertain: attempt.deliveryUncertain });
    }

    async submit(report: Report, signal: AbortSignal): Promise<ReportResult> {
        const validationError = validate(report);
        if (validationError) return failure(validationError);
        const key = reportKey(report);
        const attempt = this.attemptFor(key);
        if (bodyTooLarge(serializeReport(report, attempt.id, '', '0'))) return failure(TOO_LARGE);

        let stage: 'prepare report' | 'request challenge' | 'solve challenge' | 'send report' = 'prepare report';
        let refreshedExpired = false;
        let retriedRejected = false;
        try {
            while (!signal.aborted) {
                const blocked = this.canAttempt(attempt);
                if (blocked) return blocked;

                stage = 'request challenge';
                const challengeResponse = await this.transport('/v1/challenge', signal);
                stage = 'prepare report';
                if (challengeResponse.status !== 200) return this.handleFailure(challengeResponse, attempt);
                const challenge = readChallenge(challengeResponse, this.now());
                if (!challenge) return failure('The report service returned an invalid challenge. Try again later.');
                stage = 'solve challenge';
                const nonce = await this.proof(challenge, signal);
                stage = 'prepare report';
                if (signal.aborted) break;
                if (nonce === undefined || this.now() >= challenge.expiresAt) {
                    if (refreshedExpired) return failure(INVALID_CHALLENGE);
                    refreshedExpired = true;
                    continue;
                }

                const payload = serializeReport(report, attempt.id, challenge.token, nonce);
                if (bodyTooLarge(payload)) return failure(TOO_LARGE);
                const blockedBeforeSend = this.canAttempt(attempt);
                if (blockedBeforeSend) return blockedBeforeSend;
                let authorization: string | undefined;
                if (this.ownerToken) {
                    const lookup = await this.ownerToken();
                    if (lookup.status === 'failed') {
                        return failure('Could not read the local reporter token from VS Code secret storage.');
                    }
                    if (lookup.status === 'present') {
                        const token = validateOwnerToken(lookup.token);
                        if (!token) {
                            return failure('Could not read the local reporter token from VS Code secret storage.');
                        }
                        authorization = `Bearer ${token}`;
                    }
                }
                attempt.firstSentAt ??= this.now();
                stage = 'send report';
                const response = await this.transport('/v1/reports', signal, payload, authorization);
                stage = 'prepare report';
                const { status, body } = response;
                if ((status === 201 || (status === 200 && body?.duplicate === true)) &&
                    body?.ok === true && body.reportId === attempt.id) {
                    this.attempts.delete(key);
                    return { ok: true, reportId: attempt.id };
                }
                if (status === 400 && body?.error === 'invalid_challenge') {
                    if (!attempt.deliveryUncertain) attempt.firstSentAt = undefined;
                    if (retriedRejected) return failure(INVALID_CHALLENGE);
                    retriedRejected = true;
                    continue;
                }
                const result = this.handleFailure(response, attempt, true);
                if (!attempt.deliveryUncertain) attempt.firstSentAt = undefined;
                return result;
            }
        } catch {
            if (stage === 'send report') attempt.deliveryUncertain = true;
            if (!signal.aborted) {
                // Raw exception messages and stacks can include system paths or report data.
                console.error(`[Agent Rules Sync] Report Issue failed to ${stage}.`);
                if (stage === 'request challenge' || stage === 'send report') {
                    return failure(UNAVAILABLE, { deliveryUncertain: attempt.deliveryUncertain });
                }
                const message = stage === 'solve challenge'
                    ? 'The extension could not complete the security check. Try again or use the fallback controls.'
                    : 'The extension could not prepare the report. Try again or use the fallback controls.';
                return failure(message, { deliveryUncertain: attempt.deliveryUncertain });
            }
        }
        return failure(
            'Submission cancelled. If delivery had already started, retry with the same details.',
            { deliveryUncertain: attempt.deliveryUncertain }
        );
    }
}

async function sendRequest(
    route: Parameters<Transport>[0],
    signal: AbortSignal,
    body?: string,
    authorization?: string
): Promise<Response> {
    const timeoutController = new AbortController();
    const abort = () => timeoutController.abort();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    const timeout = setTimeout(abort, HTTP_TIMEOUT_MS);
    try {
        return await new Promise<Response>((resolve, reject) => {
            const url = new URL(route, INTAKE_URL);
            const headers: Record<string, string | number> | undefined = body === undefined ? undefined : {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body, 'utf8'),
                ...(route === '/v1/reports' && authorization && url.protocol === 'https:' && url.host === new URL(INTAKE_URL).host
                    ? { Authorization: authorization } : {})
            };
            const req = request(url, {
                method: body === undefined ? 'GET' : 'POST',
                signal: timeoutController.signal,
                headers
            }, res => {
                const chunks: Buffer[] = [];
                let bytes = 0;
                res.on('data', (chunk: Buffer) => {
                    bytes += chunk.length;
                    if (bytes > MAX_BODY_BYTES) {
                        res.destroy(new Error('Issue intake response exceeded the size limit'));
                        return;
                    }
                    chunks.push(chunk);
                });
                res.once('error', reject);
                res.once('end', () => {
                    let parsed: Response['body'] = null;
                    try {
                        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                        if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value;
                    } catch {
                        // Keep the HTTP status and retry header usable even when the response is not JSON.
                        console.warn('[Agent Rules Sync] Issue intake returned a response that was not JSON.');
                    }
                    resolve({
                        status: res.statusCode ?? 0, date: res.headers.date,
                        retryAfter: res.headers['retry-after'], body: parsed
                    });
                });
            });
            req.once('error', reject);
            req.end(body);
        });
    } finally {
        clearTimeout(timeout);
        signal.removeEventListener('abort', abort);
    }
}

export function validateOwnerToken(raw: string | undefined): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.replace(/[\r\n]+$/, '');
    return trimmed && OWNER_TOKEN_PATTERN.test(trimmed) ? trimmed : undefined;
}

export async function readSecretOwnerToken(
    secrets: { get(key: string): Thenable<string | undefined> }
): Promise<OwnerTokenLookup> {
    let raw: string | undefined;
    try {
        raw = await secrets.get(OWNER_TOKEN_SECRET_KEY);
    } catch {
        return { status: 'failed' };
    }
    if (raw === undefined) return { status: 'absent' };
    const token = validateOwnerToken(raw);
    return token ? { status: 'present', token } : { status: 'failed' };
}
