import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { IssueReporter, prepareReport, readSecretOwnerToken } from './issueIntake';
import { SyncDiagnostics } from './reportDiagnostics';

const GITHUB_ISSUES = 'https://github.com/oana-ffg/AI-rules-sync-extension/issues';

export class ReportIssuePanel implements vscode.Disposable {
    private panel: vscode.WebviewPanel | undefined;
    private active: AbortController | undefined;
    private readonly reporter: IssueReporter;

    constructor(
        private readonly appVersion: string,
        private readonly sync: SyncDiagnostics,
        secrets?: Pick<vscode.SecretStorage, 'get'>
    ) {
        this.reporter = new IssueReporter(
            undefined,
            undefined,
            undefined,
            secrets ? () => readSecretOwnerToken(secrets) : undefined
        );
    }

    show(): void {
        const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;
        if (this.panel) {
            this.panel.reveal(column);
            return;
        }
        const panel = vscode.window.createWebviewPanel('agentRulesReportIssue', 'Report Issue', column, {
            enableScripts: true,
            localResourceRoots: [],
            retainContextWhenHidden: true
        });
        this.panel = panel;
        const os = `${process.platform} ${process.arch}`;
        // Freeze the preview for this panel so background sync cannot change what the user reviews.
        const diagnostics = this.sync.snapshot(this.appVersion, vscode.version, os);
        const post = (message: object) => this.panel === panel && panel.webview.postMessage(message);
        const messages = panel.webview.onDidReceiveMessage(async message => {
            try {
                switch (message?.command) {
                    case 'ready':
                        post({ type: 'diagnostics', text: diagnostics });
                        break;
                    case 'submit': {
                        if (this.active) return;
                        const controller = new AbortController();
                        this.active = controller;
                        try {
                            const report = prepareReport(message, this.appVersion, os, diagnostics);
                            const result = await this.reporter.submit(report, controller.signal);
                            post({ type: 'result', ...result });
                        } finally {
                            if (this.active === controller) this.active = undefined;
                        }
                        break;
                    }
                    case 'cancel':
                        this.active?.abort();
                        break;
                    case 'copyReport': {
                        const report = prepareReport(message, this.appVersion, os, diagnostics);
                        await vscode.env.clipboard.writeText(this.reporter.copyText(report));
                        post({ type: 'notice', text: 'Report copied.' });
                        break;
                    }
                    case 'copyDiagnostics':
                        if (message.includeLogs !== true) return;
                        await vscode.env.clipboard.writeText(diagnostics);
                        post({ type: 'notice', text: 'Diagnostics copied.' });
                        break;
                    case 'openIssues':
                        if (!await vscode.env.openExternal(vscode.Uri.parse(GITHUB_ISSUES))) {
                            post({ type: 'notice', text: 'Could not open GitHub Issues.', error: true });
                        }
                        break;
                    case 'close':
                        panel.dispose();
                        break;
                }
            } catch {
                console.error('[Agent Rules Sync] Report Issue panel action failed.');
                if (message?.command === 'submit') {
                    post({ type: 'result', ok: false, message: 'Could not submit the report. Try again or use the fallback controls.' });
                } else {
                    post({ type: 'notice', text: 'Could not complete the requested action.', error: true });
                }
            }
        });
        const dispose = panel.onDidDispose(() => {
            messages.dispose();
            dispose.dispose();
            this.active?.abort();
            this.active = undefined;
            this.panel = undefined;
        });
        panel.webview.html = formHtml();
    }

    dispose(): void {
        this.panel?.dispose();
    }
}

function formHtml(): string {
    const nonce = randomBytes(16).toString('base64');
    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Report Issue</title>
    <style nonce="${nonce}">
        body {
            margin: 0;
            color: var(--vscode-foreground);
            background: var(--vscode-editor-background);
            font: var(--vscode-font-size) var(--vscode-font-family);
        }
        main { max-width: 42rem; margin: auto; padding: 1.5rem; }
        h1 { margin-top: 0; }
        fieldset { display: grid; gap: .55rem; margin: 0; padding: 0; border: 0; min-width: 0; }
        label { display: block; font-weight: 600; }
        input:not([type="checkbox"]), textarea, pre {
            box-sizing: border-box;
            width: 100%;
            min-width: 0;
            margin: 0 0 .65rem;
            padding: .6rem;
            font: inherit;
            color: var(--vscode-input-foreground);
            background: var(--vscode-input-background);
            border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
            border-radius: 3px;
        }
        textarea { min-height: 9rem; resize: vertical; }
        .opt-in { display: flex; align-items: center; gap: .5rem; }
        pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 9rem; overflow: auto; }
        .actions { display: flex; flex-wrap: wrap; align-items: center; gap: .6rem; margin-top: 1rem; }
        button {
            padding: .45rem .8rem;
            border: 1px solid var(--vscode-button-border, transparent);
            border-radius: 3px;
            font: inherit;
            color: var(--vscode-button-secondaryForeground);
            background: var(--vscode-button-secondaryBackground);
            cursor: pointer;
        }
        button:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
        button[type="submit"] { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
        button[type="submit"]:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
        button:disabled { opacity: .6; cursor: default; }
        :focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
        [role="alert"] { color: var(--vscode-errorForeground); }
        [hidden] { display: none; }
    </style>
</head>
<body>
    <main>
        <h1>Report Issue</h1>
        <form id="report" novalidate>
            <fieldset id="fields">
                <label for="summary">Summary (optional)</label>
                <input id="summary" type="text" maxlength="160">
                <label for="description">Description (required)</label>
                <textarea id="description" required maxlength="4000"></textarea>
                <label for="reply">Reply email (optional)</label>
                <input id="reply" type="email" autocomplete="email" maxlength="254">
                <label class="opt-in">
                    <input type="checkbox" id="opt-in" aria-controls="diagnostics" disabled>
                    Include diagnostic logs
                </label>
                <section id="diagnostics" aria-labelledby="preview-title" hidden>
                    <h2 id="preview-title">Diagnostic preview</h2>
                    <pre id="preview" tabindex="0" aria-labelledby="preview-title"></pre>
                </section>
            </fieldset>
            <div class="actions">
                <button id="submit" type="submit">Submit report</button>
                <button id="cancel" type="button" hidden>Cancel submission</button>
                <button id="close" type="button" hidden>Close</button>
            </div>
            <p id="status" role="status"></p>
            <p id="error" role="alert"></p>
            <p id="retry" role="status"></p>
            <p id="delivery-note" role="status"></p>
            <div id="fallback" class="actions" hidden>
                <button type="button" id="copy">Copy Report</button>
                <button type="button" id="copy-diagnostics" hidden>Copy diagnostics</button>
                <button type="button" id="issues">Open GitHub Issues</button>
            </div>
            <p id="notice" role="status"></p>
        </form>
    </main>
    <script nonce="${nonce}">
        const vscode = acquireVsCodeApi();
        const get = id => document.getElementById(id);
        const form = get('report');
        const fields = get('fields');
        const optIn = get('opt-in');
        const submit = get('submit');
        const cancel = get('cancel');
        const close = get('close');
        const status = get('status');
        const error = get('error');
        const retry = get('retry');
        const fallback = get('fallback');
        let busy = false;
        let submitted = false;
        let retryAt = 0;
        let blockedDetails;
        let timer;

        function details() {
            return {
                summary: get('summary').value.trim(),
                message: get('description').value.trim(),
                replyTo: get('reply').value.trim(),
                includeLogs: optIn.checked
            };
        }

        function updateControls() {
            clearTimeout(timer);
            const remaining = retryAt - Date.now();
            fields.disabled = busy || submitted;
            submit.hidden = submitted;
            submit.disabled = busy || remaining > 0 || blockedDetails === JSON.stringify(details());
            cancel.hidden = !busy;
            close.hidden = !submitted;
            get('diagnostics').hidden = !optIn.checked;
            get('copy-diagnostics').hidden = !optIn.checked;
            retry.textContent = remaining > 0 ? 'Retry available ' + new Date(retryAt).toLocaleString() + '.' : '';
            if (remaining > 0) timer = setTimeout(updateControls, Math.min(remaining, 2147483647));
        }

        form.addEventListener('input', updateControls);
        form.addEventListener('submit', event => {
            event.preventDefault();
            if (submit.disabled || submitted) return;
            busy = true;
            status.textContent = 'Submitting report…';
            error.textContent = '';
            get('notice').textContent = '';
            get('delivery-note').textContent = '';
            fallback.hidden = true;
            cancel.disabled = false;
            updateControls();
            cancel.focus();
            vscode.postMessage({ command: 'submit', ...details() });
        });
        cancel.addEventListener('click', () => {
            cancel.disabled = true;
            status.textContent = 'Cancelling submission…';
            vscode.postMessage({ command: 'cancel' });
        });
        close.addEventListener('click', () => vscode.postMessage({ command: 'close' }));
        get('copy').addEventListener('click', () => vscode.postMessage({ command: 'copyReport', ...details() }));
        get('copy-diagnostics').addEventListener('click', () => {
            if (optIn.checked) vscode.postMessage({ command: 'copyDiagnostics', includeLogs: true });
        });
        get('issues').addEventListener('click', () => vscode.postMessage({ command: 'openIssues' }));
        window.addEventListener('message', ({ data }) => {
            switch (data.type) {
                case 'diagnostics':
                    get('preview').textContent = data.text;
                    optIn.disabled = false;
                    break;
                case 'result':
                    busy = false;
                    submitted = data.ok;
                    retryAt = data.retryAt ?? 0;
                    if (data.blocked) blockedDetails = JSON.stringify(details());
                    status.textContent = data.ok ? 'Report submitted. Report ID: ' + data.reportId : '';
                    error.textContent = data.ok ? '' : data.message;
                    get('delivery-note').textContent = data.deliveryUncertain
                        ? 'Changing the details will send a separate report. The previous report may still arrive.'
                        : '';
                    fallback.hidden = data.ok;
                    updateControls();
                    if (data.ok) close.focus();
                    else if (submit.disabled) get('copy').focus();
                    else submit.focus();
                    break;
                case 'notice': {
                    const notice = get('notice');
                    notice.setAttribute('role', data.error ? 'alert' : 'status');
                    notice.textContent = data.text;
                    break;
                }
            }
        });
        vscode.postMessage({ command: 'ready' });
    </script>
</body>
</html>`;
}
