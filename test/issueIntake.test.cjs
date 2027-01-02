const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { IssueReporter, OWNER_TOKEN_SECRET_KEY, prepareReport, readSecretOwnerToken, serializeReport } = require('../out/issueIntake');
const { hasLeadingZeroBits, solveProof } = require('../out/reportProof');
const { SyncDiagnostics } = require('../out/reportDiagnostics');

const NOW = 1_800_000_000_000;
const UUID_V4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const report = (draft = {}, diagnostics = 'Reviewed diagnostics\n') => prepareReport({
    message: '  Sync failed.  ', ...draft
}, ' V1.2.0 ', 'darwin arm64', diagnostics);
const challenge = (token, expiresAt = NOW + 300_000) => ({
    status: 200, body: { token, difficulty: 0, expiresAt: new Date(expiresAt).toISOString() }
});

function fakeIntake(...responses) {
    let now = NOW;
    const calls = [];
    let challengeCount = 0;
    const reporter = new IssueReporter(async (route, signal, body) => {
        calls.push({ route, body });
        if (route === '/v1/challenge') {
            if (responses[0]?.challengeResponse) return responses.shift().challengeResponse;
            return challenge('challenge-' + ++challengeCount, now + 300_000);
        }
        const payload = JSON.parse(body);
        const response = responses.shift();
        if (response instanceof Error) throw response;
        return response ?? { status: 201, body: { ok: true, reportId: payload.reportId } };
    }, async () => '0', () => now);
    return {
        reporter, calls,
        submit: (details = report(), signal = new AbortController().signal) => reporter.submit(details, signal),
        advance(milliseconds) { now += milliseconds; },
        payloads: () => calls.filter(({ body }) => body !== undefined).map(({ body }) => JSON.parse(body))
    };
}

test('proof checks the high bits at difficulties 0, 8, 12 and 24', () => {
    assert.equal(hasLeadingZeroBits(Buffer.from([0xff]), 0), true);
    assert.equal(hasLeadingZeroBits(Buffer.from([0, 0xff]), 8), true);
    assert.equal(hasLeadingZeroBits(Buffer.from([1, 0]), 8), false);
    assert.equal(hasLeadingZeroBits(Buffer.from([0, 0x0f]), 12), true);
    assert.equal(hasLeadingZeroBits(Buffer.from([0, 0x10]), 12), false);
    assert.equal(hasLeadingZeroBits(Buffer.from([0, 0, 0, 0xff]), 24), true);
    assert.equal(hasLeadingZeroBits(Buffer.from([0, 0, 1, 0]), 24), false);
});

test('solves valid printable proofs for 0, 8 and 12 and stops expired or cancelled work', async () => {
    const token = 'proof-test-é';
    const controller = new AbortController();
    const expiresAt = Date.now() + 30_000;
    for (const difficulty of [0, 8, 12]) {
        const nonce = await solveProof({ token, difficulty, expiresAt }, controller.signal);
        assert.match(nonce, /^[ -~]{1,64}$/);
        if (!difficulty) assert.equal(nonce, '0');
        const hex = createHash('sha256').update(token + ':' + nonce, 'utf8').digest('hex');
        assert.equal(hex.slice(0, difficulty / 4), '0'.repeat(difficulty / 4));
    }
    assert.equal(await solveProof({ token, difficulty: 12, expiresAt: Date.now() }, controller.signal), undefined);
    const pending = solveProof({ token, difficulty: 24, expiresAt }, controller.signal);
    controller.abort();
    await assert.rejects(pending, /cancelled/);
});

test('sends only v1 fields, omits absent optional fields and shares only the reviewed diagnostics', async () => {
    const intake = fakeIntake();
    const optOut = await intake.submit(report({ includeLogs: 'true', logs: 'untrusted' }));
    assert.equal(optOut.ok, true);
    assert.match(optOut.reportId, UUID_V4);
    assert.deepEqual(intake.payloads()[0], {
        reportId: optOut.reportId, challengeToken: 'challenge-1', challengeNonce: '0',
        project: 'ai-rules-sync-extension', appVersion: '1.2.0', os: 'darwin arm64',
        message: 'Sync failed.', includeLogs: false
    });

    const exact = 'Extension version: 1.2.0\nVS Code version: 1.110.2\n';
    const optIn = await intake.submit(report({
        summary: ' Sync ', message: ' broken\n today ', replyTo: ' a+b@example.test ',
        includeLogs: true, logs: 'untrusted replacement'
    }, exact));
    assert.deepEqual(intake.payloads()[1], {
        reportId: optIn.reportId, challengeToken: 'challenge-2', challengeNonce: '0',
        project: 'ai-rules-sync-extension', appVersion: '1.2.0', os: 'darwin arm64',
        summary: 'Sync', message: 'broken\n today', replyTo: 'a+b@example.test',
        includeLogs: true, logs: exact
    });
});

test('validates UTF-16 field limits and reply email before fetching a challenge', async () => {
    const intake = fakeIntake();
    for (const [draft, expected] of [
        [{ message: '' }, /description/],
        [{ message: '😀'.repeat(2001) }, /description/],
        [{ summary: 'é'.repeat(161) }, /summary/],
        [{ summary: 'first\nsecond' }, /summary/],
        [{ replyTo: 'Name <a@example.test>' }, /reply email/],
        [{ replyTo: 'a,b@example.test' }, /reply email/],
        [{ replyTo: 'é@example.test' }, /reply email/],
        [{ replyTo: 'x'.repeat(65) + '@example.test' }, /reply email/],
        [{ replyTo: 'a@example.test\nb@example.test' }, /reply email/],
    ]) {
        assert.match((await intake.submit(report(draft))).message, expected);
    }
    assert.equal(intake.calls.length, 0);
    assert.equal((await intake.submit(report({ summary: 'é'.repeat(160), message: '😀'.repeat(2000) }))).ok, true);
});

test('enforces the diagnostic UTF-8 cap and leaves diagnostics unchanged at the limit', async () => {
    const intake = fakeIntake();
    const diagnostics = '😀'.repeat(12_500);
    assert.equal(Buffer.byteLength(diagnostics), 50_000);
    assert.equal((await intake.submit(report({ includeLogs: true }, diagnostics))).ok, true);
    assert.equal(intake.payloads()[0].logs, diagnostics);
    assert.match((await intake.submit(report({ includeLogs: true }, diagnostics + 'é'))).message, /diagnostics are too large/);
    assert.equal(intake.calls.length, 2);
});

test('enforces the exact escaped JSON byte cap, including token and nonce', async () => {
    const details = report({ includeLogs: true, message: 'é\n"\\😀' }, '😀'.repeat(12_500));
    const baseline = serializeReport(details, 'a18d07c5-dcb3-4f41-934c-2dff4e6113f7', '', '100');
    const tokenAtLimit = 't'.repeat(65_536 - Buffer.byteLength(baseline));
    let token = tokenAtLimit;
    let writes = 0;
    const reporter = new IssueReporter(async (route, _signal, payload) => {
        if (route === '/v1/challenge') return challenge(token);
        writes++;
        assert.equal(Buffer.byteLength(payload, 'utf8'), 65_536);
        return { status: 201, body: { ok: true, reportId: JSON.parse(payload).reportId } };
    }, async () => '100', () => NOW);
    assert.equal((await reporter.submit(details, new AbortController().signal)).ok, true);
    token += 'é';
    assert.match((await reporter.submit(details, new AbortController().signal)).message, /report is too large/);
    assert.equal(writes, 1);

    const escaped = fakeIntake();
    assert.match((await escaped.submit(report({ includeLogs: true }, '\u0001'.repeat(50_000)))).message, /report is too large/);
    assert.equal(escaped.calls.length, 0);
});

test('refreshes one invalid or expired challenge and keeps the report ID stable', async () => {
    const intake = fakeIntake({ status: 400, body: { error: 'invalid_challenge' } });
    assert.equal((await intake.submit()).ok, true);
    assert.deepEqual(intake.calls.map(({ route }) => route), ['/v1/challenge', '/v1/reports', '/v1/challenge', '/v1/reports']);
    const [first, retry] = intake.payloads();
    assert.equal(first.reportId, retry.reportId);
    assert.notEqual(first.challengeToken, retry.challengeToken);

    const expired = fakeIntake({ challengeResponse: { ...challenge('expired', NOW), date: new Date(NOW).toUTCString() } });
    assert.equal((await expired.submit()).ok, true);
    assert.deepEqual(expired.calls.map(({ route }) => route), ['/v1/challenge', '/v1/challenge', '/v1/reports']);
    assert.equal(expired.payloads()[0].challengeToken, 'challenge-1');

    const expiredThenRejected = fakeIntake(
        { challengeResponse: { ...challenge('expired', NOW), date: new Date(NOW).toUTCString() } },
        { status: 400, body: { error: 'invalid_challenge' } }
    );
    assert.equal((await expiredThenRejected.submit()).ok, true);
    assert.deepEqual(expiredThenRejected.payloads().map(payload => payload.challengeToken), ['challenge-1', 'challenge-2']);

    const rejected = fakeIntake(...Array(2).fill({ status: 400, body: { error: 'invalid_challenge' } }));
    assert.match((await rejected.submit()).message, /challenge expired or was rejected/);
    assert.equal(rejected.calls.length, 4);
});

test('accepts a duplicate receipt and keeps the same ID after ambiguous network or service failures', async () => {
    let firstPayload;
    let posts = 0;
    const reporter = new IssueReporter(async (route, _signal, body) => {
        if (route === '/v1/challenge') return challenge('fresh-' + posts);
        const payload = JSON.parse(body);
        posts++;
        if (posts === 1) {
            firstPayload = payload;
            throw new Error('connection reset containing private data');
        }
        assert.equal(payload.reportId, firstPayload.reportId);
        assert.notEqual(payload.challengeToken, firstPayload.challengeToken);
        if (posts === 2) return { status: 503, body: { error: 'service_unavailable' } };
        return { status: 200, body: { ok: true, reportId: payload.reportId, duplicate: true } };
    }, async () => '0', () => NOW);
    const submit = () => reporter.submit(report(), new AbortController().signal);
    assert.match((await submit()).message, /unavailable/);
    assert.match((await submit()).message, /unavailable/);
    assert.deepEqual(await submit(), { ok: true, reportId: firstPayload.reportId });
});

test('waits for pending and delivery failures, then retries with the same ID and a fresh challenge', async () => {
    const pending = fakeIntake(
        { status: 409, retryAfter: '5', body: { error: 'report_pending' } },
        { status: 502, body: { error: 'delivery_failed' } }
    );
    const first = await pending.submit();
    assert.match(first.message, /still being delivered/);
    assert.equal(first.retryAt, NOW + 5000);
    assert.equal((await pending.submit()).retryAt, first.retryAt);
    assert.equal(pending.calls.length, 2);
    pending.advance(5000);
    const retry = await pending.submit();
    assert.match(retry.message, /could not confirm delivery/);
    assert.equal(retry.retryAt, NOW + 35_000);
    assert.equal((await pending.submit()).retryAt, retry.retryAt);
    assert.equal(pending.calls.length, 4);
    pending.advance(30_000);
    assert.equal((await pending.submit()).ok, true);
    assert.equal(new Set(pending.payloads().map(payload => payload.reportId)).size, 1);
    assert.equal(new Set(pending.payloads().map(payload => payload.challengeToken)).size, 3);
});

test('honors Retry-After on challenge and submit, including HTTP dates and a JSON fallback', async () => {
    const intake = fakeIntake(
        { challengeResponse: { status: 429, retryAfter: '30', body: null } },
        { status: 429, retryAfter: new Date(NOW + 60_000).toUTCString(), body: { error: 'rate_limited' } },
        { status: 429, retryAfter: 'invalid', body: { error: 'rate_limited', retryAfterSeconds: 10 } }
    );
    assert.equal((await intake.submit()).retryAt, NOW + 30_000);
    assert.equal((await intake.submit(report({ summary: 'edited' }))).retryAt, NOW + 30_000);
    assert.equal(intake.calls.length, 1);
    intake.advance(30_000);
    assert.equal((await intake.submit()).retryAt, NOW + 60_000);
    intake.advance(30_000);
    assert.equal((await intake.submit()).retryAt, NOW + 70_000);
    intake.advance(10_000);
    assert.equal((await intake.submit()).ok, true);
    assert.equal(new Set(intake.payloads().map(payload => payload.reportId)).size, 1);
});

test('explains content duplicates and never retries them automatically', async () => {
    const intake = fakeIntake({ status: 429, retryAfter: '60', body: { error: 'duplicate_report' } });
    const result = await intake.submit();
    assert.match(result.message, /identical report/);
    assert.equal(result.retryAt, NOW + 60_000);
    assert.equal(intake.calls.length, 2);
});

test('blocks a conflicting ID while giving changed reports a new ID', async () => {
    const intake = fakeIntake({ status: 409, body: { error: 'report_id_conflict' } });
    const original = await intake.submit();
    assert.match(original.message, /different details/);
    assert.equal(original.blocked, true);
    assert.equal((await intake.submit()).blocked, true);
    assert.equal(intake.calls.length, 2);
    assert.equal((await intake.submit(report({ summary: 'Changed' }))).ok, true);
    assert.notEqual(intake.payloads()[0].reportId, intake.payloads()[1].reportId);
});

test('stops ambiguous retries at 23 hours and retains the original ID for fallback', async () => {
    const intake = fakeIntake(new Error('connection reset'), new Error('connection reset'));
    assert.equal((await intake.submit()).ok, false);
    const id = intake.payloads()[0].reportId;
    intake.advance(23 * 60 * 60 * 1000 - 1);
    assert.equal((await intake.submit()).ok, false);
    intake.advance(1);
    const expired = await intake.submit();
    assert.equal(expired.blocked, true);
    assert.match(expired.message, /outcome is unknown/);
    assert.equal(intake.calls.length, 4);
    assert.ok(intake.reporter.copyText(report()).includes(id));

    const definitivelyRejected = fakeIntake({ status: 429, body: { error: 'rate_limited' } });
    assert.equal((await definitivelyRejected.submit()).ok, false);
    definitivelyRejected.advance(24 * 60 * 60 * 1000);
    assert.equal((await definitivelyRejected.submit()).ok, true);
});

test('handles rejection, unsupported media and malformed responses without retrying', async () => {
    for (const [response, expected] of [
        [{ status: 400, body: { error: 'invalid_report' } }, /rejected the report format/],
        [{ status: 400, body: { error: 'invalid_json' } }, /rejected the report format/],
        [{ status: 413, body: { error: 'body_too_large' } }, /report is too large/],
        [{ status: 415, body: { error: 'unsupported_media_type' } }, /rejected the JSON/],
        [{ status: 201, body: { ok: true, reportId: 'wrong' } }, /unavailable/],
        [{ status: 200, body: null }, /unavailable/],
    ]) {
        const intake = fakeIntake(response);
        assert.match((await intake.submit()).message, expected);
        assert.equal(intake.calls.length, 2);
    }

    for (const body of [null, { ...challenge('token').body, difficulty: 25 }, { ...challenge('token').body, difficulty: 0.5 }]) {
        const intake = fakeIntake({ challengeResponse: { status: 200, body } });
        assert.match((await intake.submit()).message, /invalid challenge/);
        assert.equal(intake.calls.length, 1);
    }
});

test('cancellation during proof does not send a report', async () => {
    const controller = new AbortController();
    let postCount = 0;
    const reporter = new IssueReporter(async route => {
        if (route === '/v1/challenge') return challenge('token');
        postCount++;
    }, async (_challenge, signal) => {
        assert.equal(signal, controller.signal);
        controller.abort();
        return '0';
    }, () => NOW);
    assert.match((await reporter.submit(report(), controller.signal)).message, /cancelled/);
    assert.equal(postCount, 0);
});

test('diagnostic metadata allows only safe versions, platform and fixed outcome categories', () => {
    const diagnostics = new SyncDiagnostics();
    const initial = diagnostics.snapshot('1.2.0', '1.110.0-insider', 'linux arm64');
    assert.match(initial, /VS Code version: 1\.110\.0-insider/);
    assert.match(initial, /OS\/arch: linux arm64/);
    assert.match(initial, /rules load: not attempted/);
    diagnostics.recordLoad('read errors');
    diagnostics.recordSave('file errors');
    const redacted = diagnostics.snapshot('1.2.0-/Users/oana', 'https://user:token@host', 'linux /secret');
    assert.equal(redacted, [
        'Extension version: unavailable',
        'VS Code version: unavailable',
        'OS/arch: unavailable',
        'Most recent rules load: read errors',
        'Most recent rules save: file errors'
    ].join('\n'));
});

test('uses the server clock for challenge expiry and HTTP-date Retry-After', async () => {
    const serverNow = NOW - 6 * 60_000;
    const date = new Date(serverNow).toUTCString();
    let now = NOW;
    let posts = 0;
    let requests = 0;
    const reporter = new IssueReporter(async (route, _signal, body) => {
        requests++;
        if (route === '/v1/challenge') return { ...challenge('token', serverNow + 300_000), date };
        if (++posts === 1) {
            return { status: 429, body: { error: 'rate_limited' }, date, retryAfter: new Date(serverNow + 30_000).toUTCString() };
        }
        return { status: 201, body: { ok: true, reportId: JSON.parse(body).reportId } };
    }, async proof => {
        assert.equal(proof.expiresAt, now + 300_000);
        return '0';
    }, () => now);
    const submit = () => reporter.submit(report(), new AbortController().signal);
    assert.equal((await submit()).retryAt, NOW + 30_000);
    assert.equal((await submit()).retryAt, NOW + 30_000);
    assert.equal(requests, 2);
    now += 30_000;
    assert.equal((await submit()).ok, true);
    assert.equal(posts, 2);
});

test('reports local proof failures and logs the failed stage without including raw error text', async (t) => {
    const messages = [];
    const originalError = console.error;
    console.error = message => messages.push(message);
    t.after(() => { console.error = originalError; });
    const reporter = new IssueReporter(async route => {
        assert.equal(route, '/v1/challenge');
        return challenge('token');
    }, async () => { throw new Error('proof worker at /private/workspace'); }, () => NOW);
    const result = await reporter.submit(report(), new AbortController().signal);
    assert.match(result.message, /extension could not complete the security check/);
    assert.match(messages.join('\n'), /failed to solve challenge/);
    assert.doesNotMatch(messages.join('\n'), /private|workspace/);
});

test('attaches validated owner bearer token only to /v1/reports, blocks POST on credential failure, and surfaces 401', async () => {
    const authSeen = [];
    const reporter = new IssueReporter(async (route, _signal, body, authorization) => {
        authSeen.push([route, authorization]);
        if (route === '/v1/challenge') return challenge('tok');
        return { status: 201, body: { ok: true, reportId: JSON.parse(body).reportId } };
    }, async () => '0', () => NOW, async () => ({ status: 'present', token: 'ext_owner_token\n' }));
    const ok = await reporter.submit(report(), new AbortController().signal);
    assert.equal(ok.ok, true);
    assert.deepEqual(authSeen, [['/v1/challenge', undefined], ['/v1/reports', 'Bearer ext_owner_token']]);

    const rejected = new IssueReporter(async route => {
        if (route === '/v1/challenge') return challenge('tok2');
        return { status: 401, body: { ok: false, error: 'unauthorized', message: 'Invalid reporter token.' } };
    }, async () => '0', () => NOW, async () => ({ status: 'present', token: 'revoked' }));
    const fail = await rejected.submit(report(), new AbortController().signal);
    assert.equal(fail.ok, false);
    assert.match(fail.message, /reporter token was rejected/);

    const routesOnCredFail = [];
    const credFail = new IssueReporter(async route => {
        routesOnCredFail.push(route);
        return challenge('tok3');
    }, async () => '0', () => NOW, async () => ({ status: 'failed' }));
    const credResult = await credFail.submit(report(), new AbortController().signal);
    assert.equal(credResult.ok, false);
    assert.match(credResult.message, /VS Code secret storage/);
    assert.deepEqual(routesOnCredFail, ['/v1/challenge']);

    const store = new Map();
    const secrets = {
        async get(key) {
            assert.equal(key, OWNER_TOKEN_SECRET_KEY);
            return store.get(key);
        }
    };
    assert.deepEqual(await readSecretOwnerToken(secrets), { status: 'absent' });
    store.set(OWNER_TOKEN_SECRET_KEY, 'secret_tok_123\n');
    assert.deepEqual(await readSecretOwnerToken(secrets), { status: 'present', token: 'secret_tok_123' });
    store.set(OWNER_TOKEN_SECRET_KEY, 'bad token');
    assert.deepEqual(await readSecretOwnerToken(secrets), { status: 'failed' });
    assert.deepEqual(
        await readSecretOwnerToken({ async get() { throw new Error('locked'); } }),
        { status: 'failed' }
    );
});
