import { createHash } from 'node:crypto';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

export function hasLeadingZeroBits(digest: Uint8Array, bits: number): boolean {
    const wholeBytes = Math.floor(bits / 8);
    for (let index = 0; index < wholeBytes; index++) {
        if (digest[index] !== 0) return false;
    }
    const remaining = bits % 8;
    return remaining === 0 || (digest[wholeBytes] >> (8 - remaining)) === 0;
}

type ProofInput = { token: string; difficulty: number; expiresAt: number };

function search({ token, difficulty, expiresAt }: ProofInput): string | undefined {
    const prefix = createHash('sha256').update(token + ':', 'utf8');
    for (let candidate = 0; ; candidate++) {
        if (candidate % 4096 === 0 && Date.now() >= expiresAt) return undefined;
        const nonce = String(candidate);
        if (hasLeadingZeroBits(prefix.copy().update(nonce).digest(), difficulty)) return nonce;
    }
}

if (!isMainThread) {
    parentPort!.postMessage(search(workerData as ProofInput));
}

export async function solveProof(input: ProofInput, signal: AbortSignal): Promise<string | undefined> {
    if (signal.aborted) throw new Error('Proof cancelled');
    if (Date.now() >= input.expiresAt) return undefined;
    if (input.difficulty === 0) return '0';

    const worker = new Worker(__filename, { workerData: input });
    let cancel: () => void = () => undefined;
    try {
        return await new Promise<string | undefined>((resolve, reject) => {
            cancel = () => reject(new Error('Proof cancelled'));
            signal.addEventListener('abort', cancel, { once: true });
            worker.once('message', resolve);
            worker.once('error', reject);
            worker.once('exit', code => reject(new Error(`Proof worker exited before returning a result (${code})`)));
        });
    } finally {
        signal.removeEventListener('abort', cancel);
        await worker.terminate();
    }
}
