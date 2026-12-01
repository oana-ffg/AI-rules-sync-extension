type LoadOutcome = 'no workspace' | 'no files configured' | 'no rules found' | 'loaded' | 'read errors';
type SaveOutcome = 'no workspace' | 'no files configured' | 'cancelled' | 'saved' | 'file errors' | 'failed';

export class SyncDiagnostics {
    private load: LoadOutcome | 'not attempted' = 'not attempted';
    private save: SaveOutcome | 'not attempted' = 'not attempted';

    recordLoad(outcome: LoadOutcome): void {
        this.load = outcome;
    }

    recordSave(outcome: SaveOutcome): void {
        this.save = outcome;
    }

    snapshot(appVersion: string, editorVersion: string, os: string): string {
        // Only version numbers and known build channels cross this boundary.
        const version = /^\d{1,8}\.\d{1,8}\.\d{1,8}(?:-(?:insider|exploration))?$/;
        const runtime = /^(?:aix|android|darwin|freebsd|haiku|linux|openbsd|sunos|win32|cygwin|netbsd) (?:arm|arm64|ia32|loong64|mips|mipsel|ppc|ppc64|riscv64|s390|s390x|x64)$/;
        return [
            `Extension version: ${version.test(appVersion) ? appVersion : 'unavailable'}`,
            `VS Code version: ${version.test(editorVersion) ? editorVersion : 'unavailable'}`,
            `OS/arch: ${runtime.test(os) ? os : 'unavailable'}`,
            `Most recent rules load: ${this.load}`,
            `Most recent rules save: ${this.save}`
        ].join('\n');
    }
}
