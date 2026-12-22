// Minimal Node.js types used by src/worker.ts (instead of @types/node).
declare class Buffer extends Uint8Array {
  static alloc(size: number): Buffer
  static from(data: Uint8Array): Buffer
  static concat(list: readonly Uint8Array[]): Buffer
  subarray(start?: number, end?: number): Buffer
  lastIndexOf(value: number): number
  toString(encoding?: string): string
}
declare const process: { env: Record<string, string | undefined>; platform: string; pid: number; memoryUsage(): { rss: number }; kill(pid: number, signal: 0): boolean }
declare function setImmediate(callback: (value?: unknown) => void): unknown

declare module 'node:crypto' {
  export function createHash(algorithm: string): { update(input: string): { digest(encoding: 'hex'): string } }
}
declare module 'node:fs' {
  type FileHandle = {
    read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
    write(text: string): Promise<unknown>
    close(): Promise<void>
  }
  export const promises: {
    readdir(dir: string): Promise<string[]>
    stat(file: string): Promise<{ size: number; mtimeMs: number; mode: number }>
    open(file: string, flags: string): Promise<FileHandle>
    readFile(file: string, encoding: 'utf8'): Promise<string>
    writeFile(file: string, text: string, options?: 'utf8' | { encoding?: 'utf8'; mode?: number }): Promise<void>
    appendFile(file: string, text: string): Promise<void>
    copyFile(from: string, to: string): Promise<void>
    rename(from: string, to: string): Promise<void>
    realpath(file: string): Promise<string>
    symlink(target: string, link: string): Promise<void>
    mkdir(dir: string, options?: { recursive?: boolean }): Promise<unknown>
    rm(file: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
    utimes(file: string, atime: Date, mtime: Date): Promise<void>
  }
}
declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: readonly string[],
    options: { timeout?: number; windowsHide?: boolean; maxBuffer?: number },
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): unknown
}
declare module 'node:os' {
  const os: { homedir(): string; tmpdir(): string }
  export default os
}
declare module 'node:path' {
  const path: { join(...parts: string[]): string; basename(p: string): string; dirname(p: string): string }
  export default path
}
