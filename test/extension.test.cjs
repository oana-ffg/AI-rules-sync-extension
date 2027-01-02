const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const vm = require('node:vm');
const https = require('https');
const { EventEmitter } = require('node:events');

const commands = new Map();
let workspaceFolder;
let ruleFiles;
let panel;
let warningChoice;
let warnings = [];
let errors = [];
let infos = [];
let inputBox;
let quickPick;
let configUpdates = [];
let configListener;
let copiedText;
let openedUrl;
const secretStore = new Map();
const secrets = {
    async get(key) { return secretStore.get(key); },
    async store(key, value) { secretStore.set(key, value); },
    async delete(key) { secretStore.delete(key); },
};
const vscode = {
    version: '1.110.2',
    Uri: { parse: value => value },
    env: {
        clipboard: { async writeText(value) { copiedText = value; } },
        async openExternal(url) { openedUrl = url; return true; },
    },
    commands: { registerCommand(name, callback) { commands.set(name, callback); return { dispose() {} }; } },
    StatusBarAlignment: { Right: 1 },
    ViewColumn: { One: 1 },
    ConfigurationTarget: { Workspace: 2 },
    workspace: {
        get workspaceFolders() { return workspaceFolder ? [{ uri: { fsPath: workspaceFolder } }] : undefined; },
        getConfiguration() {
            return {
                get() { return ruleFiles; },
                async update(key, value, target) { configUpdates.push({ key, value, target }); },
            };
        },
        onDidChangeConfiguration(callback) { configListener = callback; return { dispose() {} }; },
    },
    window: {
        createStatusBarItem() { return { show() {}, dispose() {} }; },
        showErrorMessage(message) { errors.push(message); },
        showInformationMessage(message) { infos.push(message); },
        async showWarningMessage(message) { warnings.push(message); return typeof warningChoice === 'function' ? warningChoice() : warningChoice; },
        async showInputBox(options) { return inputBox(options); },
        async showQuickPick(items) { return quickPick(items); },
        createWebviewPanel(viewType, title, column, options) {
            const webviewPanel = {
                viewType, title, options,
                messages: [],
                webview: {
                    onDidReceiveMessage(callback) { webviewPanel.receive = callback; return { dispose() {} }; },
                    postMessage(message) { webviewPanel.messages.push(message); },
                },
                onDidDispose(callback) { this.onDispose = callback; return { dispose() {} }; },
                onDidChangeViewState(callback) { this.onViewState = callback; },
                reveal() { this.revealed = true; },
                dispose() { const listener = this.onDispose; this.onDispose = undefined; listener?.(); },
            };
            panel = webviewPanel;
            return webviewPanel;
        },
    },
};
const originalLoad = Module._load;
Module._load = function (name, ...args) {
    return name === 'vscode' ? vscode : originalLoad.call(this, name, ...args);
};
let extension;
try { extension = require('../out/extension'); } finally { Module._load = originalLoad; }
extension.activate({ extension: { packageJSON: { version: '1.2.0' } }, secrets, subscriptions: [] });

async function withPanel(t, files, callback) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-sync-test-'));
    warningChoice = undefined;
    warnings = [];
    errors = [];
    configUpdates = [];
    workspaceFolder = path.join(root, 'workspace');
    fs.mkdirSync(workspaceFolder);
    ruleFiles = Object.keys(files);
    for (const [name, content] of Object.entries(files)) {
        if (content === null) continue;
        fs.mkdirSync(path.dirname(path.join(workspaceFolder, name)), { recursive: true });
        fs.writeFileSync(path.join(workspaceFolder, name), content);
    }
    commands.get('agentRulesSync.openRulesEditor')();
    const editorPanel = panel;
    t.after(() => { editorPanel.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
    await callback(editorPanel);
}

test('reports each configured file once when the first file is missing', async (t) => {
    await withPanel(t, { 'missing.md': null, 'second.md': 'second', 'third.md': 'third' }, async (panel) => {
        await panel.receive({ command: 'load' });
        const result = panel.messages.at(-1);
        assert.equal(result.content, 'second');
        assert.equal(result.source, 'second.md');
        assert.deepEqual(result.files.map((file) => [file.file, file.state, file.inSync]), [
            ['missing.md', 'missing', undefined], ['second.md', 'present', true], ['third.md', 'present', false],
        ]);
    });
});

test('an empty first file still has priority over later files', async (t) => {
    await withPanel(t, { 'first.md': '', 'second.md': 'second' }, async (panel) => {
        await panel.receive({ command: 'load' });
        assert.equal(panel.messages.at(-1).content, '');
        assert.equal(panel.messages.at(-1).files.length, 2);
    });
});

function runWebview(panel) {
    const elements = new Map();
    const posted = [];
    const element = () => ({
        children: [], style: {}, value: '', checked: false, listeners: new Map(),
        addEventListener(type, handler) { this.listeners.set(type, handler); },
        emit(type) { this.listeners.get(type)?.({ preventDefault() {} }); },
        focus() {},
        setAttribute(name, value) { this[name] = value; },
        appendChild(child) { this.children.push(child); },
        replaceChildren() { this.children = []; },
    });
    for (const match of panel.webview.html.matchAll(/\bid="([^"]+)"/g)) elements.set(match[1], element());
    let receive;
    const context = vm.createContext({
        acquireVsCodeApi: () => ({ postMessage(message) { posted.push(message); } }),
        document: {
            getElementById(id) { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); },
            createElement: element,
        },
        window: { addEventListener(name, callback) { if (name === 'message') receive = callback; } },
        setTimeout() {},
        clearTimeout() {},
    });
    vm.runInContext(panel.webview.html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1], context);
    return { context, elements, posted, receive(message) { receive({ data: message }); } };
}

test('renders file names as text rather than HTML', async (t) => {
    await withPanel(t, {}, async (panel) => {
        const { context, elements } = runWebview(panel);
        vm.runInContext('updateFileList([{file: "<img src=x onerror=alert(1)>", state: "missing"}])', context);
        assert.equal(elements.get('fileList').children[0].textContent, '✗ <img src=x onerror=alert(1)> (missing)');
    });
});

// Hand the webview's latest request to the extension and its replies back to the webview.
async function deliver(panel, view) {
    const alreadySent = panel.messages.length;
    await panel.receive(view.posted.at(-1));
    panel.messages.slice(alreadySent).forEach((message) => view.receive(message));
}

test('opening the editor loads the rules, and saving an edit updates every rule file', async (t) => {
    await withPanel(t, { 'AGENTS.md': 'old', 'CLAUDE.md': 'old', '.roo/rules/rules.md': null }, async (panel) => {
        const view = runWebview(panel);
        const [editor, saveBtn, status, fileList] = ['editor', 'saveBtn', 'status', 'fileList'].map((id) => view.elements.get(id));
        await deliver(panel, view);
        assert.equal(editor.value, 'old');
        assert.match(status.textContent, /loaded from AGENTS\.md/);
        assert.deepEqual(fileList.children.map((badge) => badge.className),
            ['file-status file-present', 'file-status file-present', 'file-status file-missing']);

        editor.value = 'new rules';
        saveBtn.emit('click');
        assert.equal(saveBtn.disabled, true);
        await deliver(panel, view);
        for (const file of ruleFiles) assert.equal(fs.readFileSync(path.join(workspaceFolder, file), 'utf8'), 'new rules');
        assert.deepEqual(warnings, []);
        assert.equal(saveBtn.disabled, false);
        assert.equal(status.textContent, 'Successfully saved to 3 file(s)');
        assert.ok(fileList.children.every((badge) => badge.className === 'file-status file-present'));
    });
});

test('a rule file that cannot be written is reported while the others are still saved', async (t) => {
    await withPanel(t, { 'locked.md': 'old', 'AGENTS.md': 'old' }, async (panel) => {
        const locked = path.join(workspaceFolder, 'locked.md');
        fs.chmodSync(locked, 0o444);
        const view = runWebview(panel);
        await deliver(panel, view);
        view.elements.get('editor').value = 'new rules';
        view.elements.get('saveBtn').emit('click');
        await deliver(panel, view);
        fs.chmodSync(locked, 0o644); // Windows cannot delete read-only files during cleanup.
        assert.equal(fs.readFileSync(locked, 'utf8'), 'old');
        assert.equal(fs.readFileSync(path.join(workspaceFolder, 'AGENTS.md'), 'utf8'), 'new rules');
        assert.equal(errors.length, 1);
        assert.match(errors[0], /locked\.md: /);
        assert.equal(view.elements.get('status').textContent, 'Saved to 1 file(s), failed 1 file(s)');
        assert.deepEqual(view.elements.get('fileList').children.map((badge) => badge.className),
            ['file-status file-diverged', 'file-status file-present']);
    });
});

for (const escape of ['../outside.md', 'absolute', 'symlink']) {
    test(`rejects ${escape} for loading and saving`, async (t) => {
        await withPanel(t, { 'safe.md': 'safe' }, async (panel) => {
            const outside = path.join(path.dirname(workspaceFolder), 'outside.md');
            fs.writeFileSync(outside, 'outside original');
            let file = escape;
            if (escape === 'absolute') file = outside;
            if (escape === 'symlink') {
                file = 'link.md';
                fs.symlinkSync(outside, path.join(workspaceFolder, file));
            }
            ruleFiles = [file, 'safe.md'];
            await panel.receive({ command: 'load' });
            assert.equal(panel.messages.at(-1).content, 'safe');
            assert.equal(panel.messages.at(-1).files[0].state, 'error');
            assert.match(panel.messages.at(-1).files[0].error, /workspace/);
            await panel.receive({ command: 'save', content: 'new' });
            const saved = panel.messages.find((message) => message.command === 'saveResults');
            assert.equal(saved.results[0].success, false);
            assert.equal(fs.readFileSync(outside, 'utf8'), 'outside original');
            assert.equal(fs.readFileSync(path.join(workspaceFolder, 'safe.md'), 'utf8'), 'new');
        });
    });
}

test('allows new rule files under nested workspace directories', async (t) => {
    await withPanel(t, {}, async (panel) => {
        ruleFiles = ['.github/rules.md'];
        await panel.receive({ command: 'save', content: 'rules' });
        assert.equal(panel.messages.at(-2).results[0].success, true);
        assert.equal(fs.readFileSync(path.join(workspaceFolder, '.github/rules.md'), 'utf8'), 'rules');
    });
});

test('no workspace with an empty config reports a failure', async (t) => {
    await withPanel(t, {}, async (panel) => {
        workspaceFolder = undefined;
        await panel.receive({ command: 'save', content: 'rules' });
        assert.equal(panel.messages.at(-1).command, 'saveResults');
        assert.equal(panel.messages.at(-1).error, 'No workspace folder found');
    });
});

test('rejects a new file beneath a symlinked parent outside the workspace', async (t) => {
    await withPanel(t, {}, async (panel) => {
        const outside = path.join(path.dirname(workspaceFolder), 'outside-directory');
        fs.mkdirSync(outside);
        fs.symlinkSync(outside, path.join(workspaceFolder, '.cursor'), 'junction');
        ruleFiles = ['.cursor/new-rules.md'];
        await panel.receive({ command: 'load' });
        assert.equal(panel.messages.at(-1).files[0].state, 'error');
        await panel.receive({ command: 'save', content: 'rules' });
        assert.equal(panel.messages.at(-2).results[0].success, false);
        assert.equal(fs.existsSync(path.join(outside, 'new-rules.md')), false);
    });
});

test('empty configuration in a workspace is an error and re-enables saving', async (t) => {
    await withPanel(t, {}, async (panel) => {
        await panel.receive({ command: 'save', content: 'rules' });
        const result = panel.messages.at(-1);
        assert.equal(result.error, 'No rule files configured');
        const webview = runWebview(panel);
        webview.elements.get('saveBtn').disabled = true;
        webview.receive(result);
        assert.equal(webview.elements.get('saveBtn').disabled, false);
        assert.equal(webview.elements.get('status').textContent, result.error);
        assert.equal(webview.elements.get('status').className, 'status error');
    });
});

test('webview locks down scripts, styles and local resources', async (t) => {
    await withPanel(t, {}, async (panel) => {
        const csp = panel.webview.html.match(/Content-Security-Policy" content="([^"]+)"/)[1];
        const nonce = csp.match(/script-src 'nonce-([^']+)'/)[1];
        assert.match(csp, /default-src 'none'/);
        assert.ok(panel.webview.html.includes(`<script nonce="${nonce}">`));
        assert.ok(panel.webview.html.includes(`<style nonce="${nonce}">`));
        assert.deepEqual(panel.options.localResourceRoots, []);
        assert.equal(panel.options.retainContextWhenHidden, true);
    });
});

test('keeps each file frontmatter out of the shared body and preserves it on save', async (t) => {
    const mdc = '---\nalwaysApply: true\n---\nold rules';
    await withPanel(t, { '.cursor/rules/project.mdc': mdc, 'AGENTS.md': 'old rules' }, async (panel) => {
        await panel.receive({ command: 'load' });
        assert.equal(panel.messages.at(-1).content, 'old rules');
        assert.deepEqual(panel.messages.at(-1).files.map((file) => file.inSync), [true, true]);
        await panel.receive({ command: 'save', content: 'new rules' });
        assert.deepEqual(warnings, []);
        assert.equal(fs.readFileSync(path.join(workspaceFolder, '.cursor/rules/project.mdc'), 'utf8'),
            '---\nalwaysApply: true\n---\nnew rules');
        assert.equal(fs.readFileSync(path.join(workspaceFolder, 'AGENTS.md'), 'utf8'), 'new rules');
    });
});

test('asks before overwriting files whose content differs from the loaded rules', async (t) => {
    await withPanel(t, { 'AGENTS.md': 'shared', 'CLAUDE.md': 'claude only' }, async (panel) => {
        await panel.receive({ command: 'load' });
        await panel.receive({ command: 'save', content: 'edited' });
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /CLAUDE\.md/);
        assert.doesNotMatch(warnings[0], /AGENTS\.md/);
        assert.equal(panel.messages.at(-2).error, 'Save cancelled');
        assert.deepEqual(panel.messages.at(-1).files.map((file) => file.inSync), [true, false]);
        assert.equal(fs.readFileSync(path.join(workspaceFolder, 'CLAUDE.md'), 'utf8'), 'claude only');
        assert.equal(fs.readFileSync(path.join(workspaceFolder, 'AGENTS.md'), 'utf8'), 'shared');

        warningChoice = 'Overwrite';
        await panel.receive({ command: 'save', content: 'edited' });
        assert.equal(fs.readFileSync(path.join(workspaceFolder, 'CLAUDE.md'), 'utf8'), 'edited');
    });
});

test('asks before overwriting a file edited on disk after loading', async (t) => {
    await withPanel(t, { 'AGENTS.md': 'shared' }, async (panel) => {
        await panel.receive({ command: 'load' });
        fs.writeFileSync(path.join(workspaceFolder, 'AGENTS.md'), 'edited elsewhere');
        await panel.receive({ command: 'save', content: 'edited here' });
        assert.equal(warnings.length, 1);
        assert.equal(fs.readFileSync(path.join(workspaceFolder, 'AGENTS.md'), 'utf8'), 'edited elsewhere');
    });
});

test('refreshes file statuses after saving and when the rule list changes', async (t) => {
    await withPanel(t, { 'AGENTS.md': 'rules', 'missing.md': null }, async (panel) => {
        await panel.receive({ command: 'load' });
        await panel.receive({ command: 'save', content: 'rules' });
        const statuses = panel.messages.at(-1);
        assert.equal(statuses.command, 'fileStatuses');
        assert.deepEqual(statuses.files.map((file) => [file.state, file.inSync]), [['present', true], ['present', true]]);

        ruleFiles = ['AGENTS.md'];
        configListener({ affectsConfiguration: (key) => key === 'agentRulesSync.ruleFiles' });
        assert.equal(panel.messages.at(-1).files.length, 1);
    });
});

test('reports unreadable rule paths as errors instead of missing files', async (t) => {
    await withPanel(t, { 'AGENTS.md': 'rules' }, async (panel) => {
        fs.mkdirSync(path.join(workspaceFolder, 'directory.md'));
        ruleFiles = ['directory.md', 'AGENTS.md'];
        await panel.receive({ command: 'load' });
        const [directory] = panel.messages.at(-1).files;
        assert.equal(directory.state, 'error');
        assert.match(directory.error, /EISDIR/);
    });
});

test('rejects malformed save requests and re-enables saving', async (t) => {
    await withPanel(t, { 'AGENTS.md': 'rules' }, async (panel) => {
        await panel.receive({ command: 'save', content: { toString: 'not text' } });
        assert.match(panel.messages.at(-1).error, /Invalid save request/);
        assert.equal(fs.readFileSync(path.join(workspaceFolder, 'AGENTS.md'), 'utf8'), 'rules');
    });
});

test('validates and trims new rule file paths before adding them', async (t) => {
    await withPanel(t, {}, async () => {
        ruleFiles = ['AGENTS.md'];
        let validate;
        inputBox = (options) => { validate = options.validateInput; return '  CLAUDE.md  '; };
        await commands.get('agentRulesSync.addRuleFile')();
        assert.deepEqual(configUpdates, [{ key: 'ruleFiles', value: ['AGENTS.md', 'CLAUDE.md'], target: 2 }]);
        assert.deepEqual(ruleFiles, ['AGENTS.md']);
        assert.equal(validate('.github/copilot-instructions.md'), undefined);
        assert.match(validate('../outside.md'), /inside the workspace/);
        assert.match(validate('/etc/passwd'), /relative path/);
    });
});

test('removes only the chosen rule file from the list and never adds a file twice', async (t) => {
    await withPanel(t, {}, async () => {
        ruleFiles = ['AGENTS.md', 'CLAUDE.md', '.windsurfrules'];
        inputBox = () => 'CLAUDE.md';
        await commands.get('agentRulesSync.addRuleFile')();
        quickPick = () => undefined;
        await commands.get('agentRulesSync.removeRuleFile')();
        assert.deepEqual(configUpdates, []);

        quickPick = (files) => files[1];
        await commands.get('agentRulesSync.removeRuleFile')();
        assert.deepEqual(configUpdates, [{ key: 'ruleFiles', value: ['AGENTS.md', '.windsurfrules'], target: 2 }]);
    });
});

test('adding or removing rule files without a workspace explains the problem', async (t) => {
    await withPanel(t, {}, async () => {
        workspaceFolder = undefined;
        inputBox = () => assert.fail('should not prompt without a workspace');
        await commands.get('agentRulesSync.addRuleFile')();
        await commands.get('agentRulesSync.removeRuleFile')();
        assert.deepEqual(configUpdates, []);
    });
});

test('refreshes file statuses when the panel becomes visible again', async (t) => {
    await withPanel(t, { 'AGENTS.md': 'rules' }, async (panel) => {
        await panel.receive({ command: 'load' });
        fs.writeFileSync(path.join(workspaceFolder, 'AGENTS.md'), 'edited elsewhere');
        panel.onViewState({ webviewPanel: { visible: true } });
        assert.equal(panel.messages.at(-1).command, 'fileStatuses');
        assert.equal(panel.messages.at(-1).files[0].inSync, false);
    });
});

test('re-validates paths after confirmation so a symlink swapped in meanwhile is not followed', async (t) => {
    await withPanel(t, { 'AGENTS.md': 'shared', 'CLAUDE.md': 'claude only' }, async (panel) => {
        const outside = path.join(path.dirname(workspaceFolder), 'outside.md');
        fs.writeFileSync(outside, 'outside original');
        await panel.receive({ command: 'load' });
        warningChoice = () => {
            fs.rmSync(path.join(workspaceFolder, 'AGENTS.md'));
            fs.symlinkSync(outside, path.join(workspaceFolder, 'AGENTS.md'));
            return 'Overwrite';
        };
        await panel.receive({ command: 'save', content: 'edited' });
        assert.equal(fs.readFileSync(outside, 'utf8'), 'outside original');
        const saved = panel.messages.find((message) => message.command === 'saveResults');
        assert.deepEqual(saved.results.map((result) => [result.file, result.success]), [['AGENTS.md', false], ['CLAUDE.md', true]]);
    });
});

test('asks again for files that start to differ while the confirmation is open', async (t) => {
    await withPanel(t, { 'AGENTS.md': 'shared', 'CLAUDE.md': 'claude only' }, async (panel) => {
        await panel.receive({ command: 'load' });
        const choices = [
            () => { fs.writeFileSync(path.join(workspaceFolder, 'AGENTS.md'), 'edited meanwhile'); return 'Overwrite'; },
            () => undefined,
        ];
        warningChoice = () => choices.shift()();
        await panel.receive({ command: 'save', content: 'edited' });
        assert.equal(warnings.length, 2);
        assert.match(warnings[1], /AGENTS\.md/);
        assert.doesNotMatch(warnings[1], /CLAUDE\.md/);
        assert.equal(panel.messages.at(-2).error, 'Save cancelled');
        assert.equal(fs.readFileSync(path.join(workspaceFolder, 'AGENTS.md'), 'utf8'), 'edited meanwhile');
        assert.equal(fs.readFileSync(path.join(workspaceFolder, 'CLAUDE.md'), 'utf8'), 'claude only');
    });
});

test('keeps a newline after frontmatter that ended the file', async (t) => {
    await withPanel(t, { 'rules.mdc': '---\nalwaysApply: true\n---' }, async (panel) => {
        await panel.receive({ command: 'load' });
        assert.equal(panel.messages.at(-1).content, '');
        await panel.receive({ command: 'save', content: 'new rules' });
        assert.equal(fs.readFileSync(path.join(workspaceFolder, 'rules.mdc'), 'utf8'), '---\nalwaysApply: true\n---\nnew rules');
    });
});

test('empty frontmatter stays with its own file and does not hide rules above a horizontal line', async (t) => {
    const rules = 'first\n\n---\nsecond\n';
    await withPanel(t, { 'rules.mdc': '---\n---\n' + rules, 'AGENTS.md': rules }, async (panel) => {
        await panel.receive({ command: 'load' });
        assert.equal(panel.messages.at(-1).content, rules);
        assert.deepEqual(panel.messages.at(-1).files.map((file) => file.inSync), [true, true]);
        await panel.receive({ command: 'save', content: 'new rules' });
        assert.equal(fs.readFileSync(path.join(workspaceFolder, 'rules.mdc'), 'utf8'), '---\n---\nnew rules');
        assert.equal(fs.readFileSync(path.join(workspaceFolder, 'AGENTS.md'), 'utf8'), 'new rules');
    });
});

test('keeps a byte order mark and its frontmatter with their own file', async (t) => {
    await withPanel(t, { 'rules.mdc': '\uFEFF---\nalwaysApply: true\n---\nshared', 'AGENTS.md': 'shared' }, async (panel) => {
        await panel.receive({ command: 'load' });
        assert.equal(panel.messages.at(-1).content, 'shared');
        await panel.receive({ command: 'save', content: 'new rules' });
        assert.deepEqual(warnings, []);
        assert.equal(fs.readFileSync(path.join(workspaceFolder, 'rules.mdc'), 'utf8'), '\uFEFF---\nalwaysApply: true\n---\nnew rules');
        assert.equal(fs.readFileSync(path.join(workspaceFolder, 'AGENTS.md'), 'utf8'), 'new rules');
    });
});

test('keeps each file line endings and ignores them when comparing rules', async (t) => {
    const crlf = 'one\r\ntwo\r\n';
    const mixed = 'one\r\ntwo\n';
    const mdc = '---\r\nalwaysApply: true\r\n---\r\n' + crlf;
    await withPanel(t, { 'AGENTS.md': crlf, 'mixed.md': mixed, 'rules.mdc': mdc, 'CLAUDE.md': 'one\ntwo\n' }, async (panel) => {
        const read = () => ruleFiles.map((file) => fs.readFileSync(path.join(workspaceFolder, file), 'utf8'));
        await panel.receive({ command: 'load' });
        assert.deepEqual(panel.messages.at(-1).files.map((file) => file.inSync), [true, true, true, true]);

        // A textarea returns LF whatever the loaded file used.
        await panel.receive({ command: 'save', content: 'one\ntwo\n' });
        assert.deepEqual(read(), [crlf, mixed, mdc, 'one\ntwo\n']);

        await panel.receive({ command: 'save', content: 'one\nthree\n' });
        const edited = 'one\r\nthree\r\n';
        assert.deepEqual(read(), [edited, edited, '---\r\nalwaysApply: true\r\n---\r\n' + edited, 'one\nthree\n']);
        assert.deepEqual(panel.messages.at(-1).files.map((file) => file.inSync), [true, true, true, true]);
        assert.deepEqual(warnings, []);
    });
});

async function countWrites(t, operation) {
    const counts = { writes: 0, mkdir: 0 };
    const writeFile = fs.writeFileSync;
    const mkdir = fs.mkdirSync;
    const writeMock = t.mock.method(fs, 'writeFileSync', function (...args) {
        counts.writes++;
        return writeFile.apply(this, args);
    });
    const mkdirMock = t.mock.method(fs, 'mkdirSync', function (...args) {
        counts.mkdir++;
        return mkdir.apply(this, args);
    });
    try {
        await operation();
        return counts;
    } finally {
        writeMock.mock.restore();
        mkdirMock.mock.restore();
    }
}

test('writes only changed or missing files and preserves byte-identical frontmatter and mtimes', async (t) => {
    const unchanged = '\uFEFF---\r\nalwaysApply: true\r\n---\r\ndesired';
    await withPanel(t, { 'rules.mdc': unchanged, 'old.md': 'old', 'new/rules.md': null }, async (panel) => {
        const target = path.join(workspaceFolder, 'rules.mdc');
        fs.utimesSync(target, new Date(1000000), new Date(1000000));
        const before = fs.statSync(target).mtimeMs;
        await panel.receive({ command: 'load' });
        warningChoice = 'Overwrite';
        const counts = await countWrites(t, () => panel.receive({ command: 'save', content: 'desired' }));
        assert.equal(counts.writes, 2);
        assert.equal(counts.mkdir, 1);
        assert.equal(fs.statSync(target).mtimeMs, before);
        assert.equal(fs.readFileSync(target, 'utf8'), unchanged);
        assert.equal(fs.readFileSync(path.join(workspaceFolder, 'old.md'), 'utf8'), 'desired');
        assert.equal(fs.readFileSync(path.join(workspaceFolder, 'new/rules.md'), 'utf8'), 'desired');
        assert.ok(panel.messages.at(-2).results.every(result => result.success));
    });
});

test('still writes a frontmatter separator when the old closing fence ended the file', async (t) => {
    const original = '---\nalwaysApply: true\n---';
    await withPanel(t, { 'rules.mdc': original }, async (panel) => {
        await panel.receive({ command: 'load' });
        const first = await countWrites(t, () => panel.receive({ command: 'save', content: '' }));
        assert.equal(first.writes, 1);
        assert.equal(fs.readFileSync(path.join(workspaceFolder, 'rules.mdc'), 'utf8'), original + '\n');
        const second = await countWrites(t, () => panel.receive({ command: 'save', content: '' }));
        assert.equal(second.writes, 0);
    });
});

test('opens the same report panel from the command palette and the rules editor button', async (t) => {
    await withPanel(t, {}, async editor => {
        const editorView = runWebview(editor);
        editorView.elements.get('reportBtn').emit('click');
        assert.equal(editorView.posted.at(-1).command, 'reportIssue');
        await editor.receive(editorView.posted.at(-1));
        const report = panel;
        t.after(() => report.dispose());
        assert.equal(report.title, 'Report Issue');
        assert.equal(report.viewType, 'agentRulesReportIssue');
        assert.deepEqual(report.options.localResourceRoots, []);
        commands.get('agentRulesSync.reportIssue')();
        assert.equal(panel, report);
        assert.equal(report.revealed, true);
    });
});

test('defaults diagnostics off and preserves form fields and a redacted exact preview through failure', async (t) => {
    await withPanel(t, { 'secret-rules.md': 'Private rules and git@example.com:secret/remote.git' }, async editor => {
        ruleFiles.push(path.join(workspaceFolder, 'other-secret.md'));
        await editor.receive({ command: 'load' });
        await editor.receive({ command: 'save', content: 'New secret instructions' });
        commands.get('agentRulesSync.reportIssue')();
        const report = panel;
        t.after(() => report.dispose());

        assert.match(report.webview.html, /<input type="checkbox" id="opt-in"[^>]* disabled>/);
        assert.doesNotMatch(report.webview.html, /id="opt-in"[^>]*\bchecked\b/);
        assert.match(report.webview.html, /id="diagnostics"[^>]* hidden>/);
        const view = runWebview(report);
        await report.receive(view.posted.at(-1));
        const diagnostics = report.messages.at(-1).text;
        view.receive(report.messages.at(-1));
        assert.match(diagnostics, /VS Code version: 1\.110\.2/);
        assert.match(diagnostics, /Most recent rules load: read errors/);
        assert.match(diagnostics, /Most recent rules save: file errors/);
        assert.doesNotMatch(diagnostics, /secret|workspace|\.md|git@/i);
        assert.equal(view.elements.get('preview').textContent, diagnostics);

        const form = view.elements.get('report');
        const optIn = view.elements.get('opt-in');
        form.emit('submit');
        assert.equal(view.posted.at(-1).includeLogs, false);
        assert.equal(view.posted.at(-1).logs, undefined);
        await report.receive(view.posted.at(-1));
        view.receive(report.messages.at(-1));
        assert.match(view.elements.get('error').textContent, /description/);
        assert.equal(view.elements.get('fallback').hidden, false);
        assert.equal(view.elements.get('copy-diagnostics').hidden, true);

        view.elements.get('summary').value = 'Sync issue';
        view.elements.get('description').value = 'A report to retain.';
        view.elements.get('reply').value = 'private@example.test';
        optIn.checked = true;
        form.emit('input');
        assert.equal(view.elements.get('diagnostics').hidden, false);
        assert.equal(view.elements.get('copy-diagnostics').hidden, false);
        view.elements.get('copy-diagnostics').emit('click');
        await report.receive(view.posted.at(-1));
        assert.equal(copiedText, diagnostics);

        view.elements.get('copy').emit('click');
        await report.receive(view.posted.at(-1));
        assert.match(copiedText, /Project: ai-rules-sync-extension\nVersion: 1\.2\.0\nOS: .+\nReport ID: [0-9a-f-]{36}\nSummary: Sync issue\n\nA report to retain\.$/);
        assert.doesNotMatch(copiedText, /private@example|VS Code version|Most recent/);
        view.elements.get('issues').emit('click');
        await report.receive(view.posted.at(-1));
        assert.equal(openedUrl, 'https://github.com/oana-ffg/AI-rules-sync-extension/issues');

        form.emit('submit');
        assert.equal(view.posted.at(-1).includeLogs, true);
        view.receive({ type: 'result', ok: false, deliveryUncertain: true, message: 'Try again later.', retryAt: Date.now() + 30_000 });
        assert.match(view.elements.get('delivery-note').textContent, /send a separate report/);
        assert.equal(view.elements.get('submit').disabled, true);
        assert.equal(view.elements.get('description').value, 'A report to retain.');
        assert.equal(view.elements.get('reply').value, 'private@example.test');
        assert.equal(view.elements.get('preview').textContent, diagnostics);
    });
});

test('submits the preview verbatim over host HTTPS with the v1 JSON headers', async (t) => {
    const requests = [];
    const originalRequest = https.request;
    https.request = (url, options, receive) => {
        const request = new EventEmitter();
        request.end = body => {
            requests.push({ url: String(url), options, body });
            const challenge = options.method === 'GET';
            const payload = challenge
                ? { token: 'fixture-token', difficulty: 0, expiresAt: new Date(Date.now() + 60_000).toISOString() }
                : { ok: true, reportId: JSON.parse(body).reportId };
            const response = new EventEmitter();
            response.statusCode = challenge ? 200 : 201;
            response.headers = {};
            receive(response);
            response.emit('data', Buffer.from(JSON.stringify(payload), 'utf8'));
            response.emit('end');
        };
        return request;
    };
    t.after(() => { https.request = originalRequest; });
    commands.get('agentRulesSync.reportIssue')();
    const report = panel;
    t.after(() => report.dispose());
    const view = runWebview(report);
    await report.receive(view.posted.at(-1));
    view.receive(report.messages.at(-1));
    const preview = view.elements.get('preview').textContent;
    view.elements.get('description').value = 'Sync fails for this setting: Æ';
    view.elements.get('opt-in').checked = true;
    view.elements.get('report').emit('input');
    view.elements.get('report').emit('submit');
    await report.receive(view.posted.at(-1));
    view.receive(report.messages.at(-1));

    assert.deepEqual(requests.map(({ url, options }) => [url, options.method]), [
        ['https://issue-intake.firefungames.workers.dev/v1/challenge', 'GET'],
        ['https://issue-intake.firefungames.workers.dev/v1/reports', 'POST'],
    ]);
    const { body, options: { headers } } = requests[1];
    assert.deepEqual(headers, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body, 'utf8'),
    });
    const payload = JSON.parse(body);
    assert.equal(payload.logs, preview);
    assert.equal(payload.includeLogs, true);
    assert.equal(payload.challengeNonce, '0');
    assert.equal(payload.message, 'Sync fails for this setting: Æ');
    assert.equal(report.messages.at(-1).ok, true);
    assert.equal(view.elements.get('status').textContent, `Report submitted. Report ID: ${payload.reportId}`);
});

test('cancels the host HTTPS request from the form and re-enables editing', async (t) => {
    const originalRequest = https.request;
    let requestSignal;
    let requestCount = 0;
    https.request = (_url, { signal }) => {
        requestCount++;
        requestSignal = signal;
        const request = new EventEmitter();
        request.end = () => signal.addEventListener('abort', () => request.emit('error', new Error('aborted')), { once: true });
        return request;
    };
    t.after(() => { https.request = originalRequest; });
    commands.get('agentRulesSync.reportIssue')();
    const report = panel;
    t.after(() => report.dispose());
    const view = runWebview(report);
    view.elements.get('description').value = 'Keep this description';
    view.elements.get('report').emit('submit');
    const pending = report.receive(view.posted.at(-1));
    assert.equal(view.elements.get('fields').disabled, true);
    assert.equal(view.elements.get('cancel').hidden, false);
    assert.equal(requestSignal.aborted, false);
    view.elements.get('cancel').emit('click');
    await report.receive(view.posted.at(-1));
    await pending;
    view.receive(report.messages.at(-1));
    assert.equal(requestSignal.aborted, true);
    assert.equal(requestCount, 1);
    assert.equal(view.elements.get('fields').disabled, false);
    assert.equal(view.elements.get('submit').disabled, false);
    assert.equal(view.elements.get('description').value, 'Keep this description');
    assert.match(view.elements.get('error').textContent, /cancelled/);
});

test('configures and clears the local issue reporter token via VS Code secret storage', async (t) => {
    const originalRequest = https.request;
    const seenAuth = [];
    t.after(() => {
        https.request = originalRequest;
        secretStore.clear();
        infos = [];
        errors = [];
    });
    infos = [];
    errors = [];
    let seenInputOptions;
    inputBox = (options) => {
        seenInputOptions = options;
        assert.equal(options.password, true);
        assert.equal(options.validateInput('bad token'), 'Token must contain only printable ASCII characters with no spaces.');
        assert.equal(options.validateInput('valid_token'), undefined);
        assert.equal(options.validateInput(''), undefined);
        return 'vscode_owner_tok\n';
    };
    await commands.get('agentRulesSync.configureIssueReporterToken')();
    assert.equal(seenInputOptions.password, true);
    assert.equal(secretStore.get('agentRulesSync.issueIntakeOwnerToken'), 'vscode_owner_tok');
    assert.match(infos.at(-1), /Saved local issue reporter token/);
    assert.ok(!infos.join('\n').includes('vscode_owner_tok'));

    https.request = (url, options, receive) => {
        seenAuth.push([url.pathname, options.headers?.Authorization]);
        const request = new EventEmitter();
        request.end = (body) => {
            const response = new EventEmitter();
            response.statusCode = url.pathname === '/v1/challenge' ? 200 : 201;
            response.headers = {};
            receive(response);
            const reply = url.pathname === '/v1/challenge'
                ? { token: 't', difficulty: 0, expiresAt: new Date(Date.now() + 60_000).toISOString() }
                : { ok: true, reportId: JSON.parse(body).reportId };
            response.emit('data', Buffer.from(JSON.stringify(reply)));
            response.emit('end');
        };
        return request;
    };
    commands.get('agentRulesSync.reportIssue')();
    const report = panel;
    t.after(() => report.dispose());
    await report.receive({ command: 'submit', message: 'SecretStorage auth check' });
    assert.equal(report.messages.at(-1).ok, true);
    assert.deepEqual(seenAuth, [['/v1/challenge', undefined], ['/v1/reports', 'Bearer vscode_owner_tok']]);

    inputBox = () => '';
    await commands.get('agentRulesSync.configureIssueReporterToken')();
    assert.equal(secretStore.has('agentRulesSync.issueIntakeOwnerToken'), false);
    assert.match(infos.at(-1), /Cleared local issue reporter token/);
});

test('bounds HTTPS responses and requests while retaining retry headers on non-JSON errors', async (t) => {
    const originalRequest = https.request;
    const originalTimer = global.setTimeout;
    const warnings = [];
    const originalWarn = console.warn;
    const originalError = console.error;
    console.warn = message => warnings.push(message);
    console.error = message => warnings.push(message);
    let responseKind = 'oversize';
    let expire;
    global.setTimeout = (callback, delay, ...args) => {
        if (delay === 30_000) {
            expire = callback;
            return undefined;
        }
        return originalTimer(callback, delay, ...args);
    };
    https.request = (_url, options, receive) => {
        const request = new EventEmitter();
        request.end = () => {
            if (responseKind === 'timeout') {
                options.signal.addEventListener('abort', () => request.emit('error', new Error('timeout')), { once: true });
                return;
            }
            const response = new EventEmitter();
            response.destroy = error => response.emit('error', error);
            response.statusCode = responseKind === 'oversize' ? 200 : 429;
            response.headers = { 'retry-after': '5' };
            receive(response);
            response.emit('data', responseKind === 'oversize' ? Buffer.alloc(65_537) : Buffer.from('<html>429</html>'));
            response.emit('end');
        };
        return request;
    };
    t.after(() => {
        https.request = originalRequest;
        global.setTimeout = originalTimer;
        console.warn = originalWarn;
        console.error = originalError;
    });
    commands.get('agentRulesSync.reportIssue')();
    const report = panel;
    t.after(() => report.dispose());
    const submit = () => report.receive({ command: 'submit', message: 'Network edge cases' });

    await submit();
    assert.match(report.messages.at(-1).message, /unavailable/);

    responseKind = 'timeout';
    const pending = submit();
    expire();
    await pending;
    assert.match(report.messages.at(-1).message, /unavailable/);

    responseKind = 'non-JSON';
    const since = Date.now();
    await submit();
    const result = report.messages.at(-1);
    assert.match(result.message, /rate limiting/);
    assert.ok(result.retryAt >= since + 5000);
    assert.ok(warnings.some(message => /response that was not JSON/.test(message)));
});
