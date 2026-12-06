import type { Ora } from "ora";

let activeSpinner: Ora | undefined;

type InputHandler = (chunk: Buffer | string) => void;
let activeInputHandler: InputHandler | undefined;
let inputDispatcherAttached = false;
let suspendedHandler: InputHandler | undefined;

function dispatchStdinData(chunk: Buffer | string): void {
    activeInputHandler?.(chunk);
}

/**
 * Keep one persistent raw-mode `data` listener on stdin across prompts and tasks.
 * Repeatedly dropping to 0 listeners or cycling setRawMode(false)->true in Bun on
 * Windows can stall ConPTY reads permanently.
 */
export function setActiveInputHandler(handler?: InputHandler): void {
    activeInputHandler = handler;
    if (!process.stdin.isTTY) return;
    if (handler && !inputDispatcherAttached) {
        if (!process.stdin.isRaw) {
            try {
                process.stdin.setRawMode(true);
            } catch {
                /* Ignore if TTY cannot enter raw mode. */
            }
        }
        process.stdin.resume();
        process.stdin.on("data", dispatchStdinData);
        inputDispatcherAttached = true;
    }
}

/** Temporarily hand stdin over to @inquirer/prompts (select/password/confirm). */
export function suspendRawInput(): void {
    suspendedHandler = activeInputHandler;
    activeInputHandler = undefined;
    if (inputDispatcherAttached) {
        process.stdin.off("data", dispatchStdinData);
        inputDispatcherAttached = false;
    }
    if (process.stdin.isTTY && process.stdin.isRaw) {
        try {
            process.stdin.setRawMode(false);
        } catch {
            /* Ignore if TTY already closed. */
        }
    }
}

/** Resume persistent raw input after @inquirer/prompts finishes. */
export function resumeRawInput(): void {
    const handler = suspendedHandler;
    suspendedHandler = undefined;
    if (handler) {
        setActiveInputHandler(handler);
    }
}

/** Restore normal terminal mode once on CLI exit. */
export function shutdownTerminalInput(): void {
    activeInputHandler = undefined;
    suspendedHandler = undefined;
    if (inputDispatcherAttached) {
        process.stdin.off("data", dispatchStdinData);
        inputDispatcherAttached = false;
    }
    if (process.stdin.isTTY && process.stdin.isRaw) {
        try {
            process.stdin.setRawMode(false);
        } catch {
            /* Ignore if TTY already closed. */
        }
    }
}

export function setActiveSpinner(spinner: Ora): void {
    activeSpinner = spinner;
}

export function clearActiveSpinner(spinner?: Ora): void {
    if (!spinner || activeSpinner === spinner) {
        activeSpinner = undefined;
    }
}

let savedSpinnerHandler: InputHandler | undefined;

export function pauseActiveSpinner(): boolean {
    savedSpinnerHandler = activeInputHandler;
    if (!activeSpinner?.isSpinning) return false;
    activeSpinner.stop();
    return true;
}

export function resumeActiveSpinner(wasSpinning: boolean): void {
    if (savedSpinnerHandler) {
        setActiveInputHandler(savedSpinnerHandler);
        savedSpinnerHandler = undefined;
    }
    if (wasSpinning && activeSpinner && !activeSpinner.isSpinning) {
        activeSpinner.start();
    }
}
