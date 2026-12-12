/**
 * kordoc 파싱을 본 프로세스 밖에서 한다. 같은 프로세스에서 파싱하면 큰 문서 하나에 이벤트 루프가 몇 초씩 막혀
 * 통합 호스트 헬스체크(6초)가 서버를 응답 없음으로 강제 재시작한다(2026-12-03 school·law 에서 실제로 일어남).
 * 빌드본(dist/utils/kordoc-parse-child.js 가 있을 때)은 자식 프로세스를 띄워 파싱하고 끝나면 내린다. 한 번에 하나, 시간 상한.
 * 소스 직접 실행(tsx)·시험은 같은 프로세스에서 파싱한다.
 */
import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface KordocParsed {
  success: boolean;
  fileType?: string;
  markdown?: string;
  error?: string;
  code?: string;
  warnings?: string[];
}

/** 파싱할 파일 크기 상한 — KOSIS 자치구 통계표는 수백 KB */
export const MAX_PARSE_BYTES = 20 * 1024 * 1024;
const PARSE_TIMEOUT_MS = 60_000;
const CHILD_SCRIPT = fileURLToPath(new URL('./kordoc-parse-child.js', import.meta.url));
let lane: Promise<void> = Promise.resolve();

/** kordoc 이 설치돼 있는지 (원격 배포에선 빠질 수 있다). 모듈을 불러오지 않고 경로만 찾는다 */
export function kordocAvailable(): boolean {
  try {
    import.meta.resolve('kordoc');
    return true;
  } catch {
    return false;
  }
}

export async function parseWithKordoc(ab: ArrayBuffer): Promise<KordocParsed> {
  if (ab.byteLength > MAX_PARSE_BYTES) {
    return { success: false, error: `파일이 너무 큽니다 (${Math.round(ab.byteLength / 1048576)}MB > ${MAX_PARSE_BYTES / 1048576}MB)`, code: 'FILE_TOO_LARGE' };
  }
  if (!existsSync(CHILD_SCRIPT)) {
    const { parse } = await import('kordoc' as string);
    const r = await parse(ab);
    return { success: !!r.success, fileType: r.fileType, markdown: r.markdown, error: r.error, code: r.code, warnings: r.warnings?.map((w: { message: string }) => w.message) };
  }
  const run = lane.then(() => parseInChild(CHILD_SCRIPT, ab, PARSE_TIMEOUT_MS));
  // Keep only completion in the queue, never the last workbook.
  lane = run.then(() => undefined, () => undefined);
  return run;
}

/** 자식 프로세스 하나에 파싱 한 건을 맡긴다. 자식의 표준 출력은 버린다(stdio MCP 응답과 섞이지 않게) */
export function parseInChild(script: string, ab: ArrayBuffer, timeoutMs: number): Promise<KordocParsed> {
  return new Promise((resolve) => {
    const child = fork(script, [], { execArgv: [], serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    let done = false;
    const finish = (r: KordocParsed): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      resolve(r);
    };
    const fail = (error: string, code: string): void => finish({ success: false, error, code });
    const timer = setTimeout(() => fail(`파싱이 ${Math.round(timeoutMs / 1000)}초 안에 끝나지 않음`, 'PARSE_TIMEOUT'), timeoutMs);
    child.once('message', (m) => finish(m as KordocParsed));
    child.once('error', (e) => fail(`파싱 프로세스 오류: ${e.message}`, 'PARSE_PROCESS'));
    child.once('exit', (code, signal) => fail(`파싱 프로세스가 결과 없이 끝남 (${signal ?? code})`, 'PARSE_PROCESS'));
    child.send(new Uint8Array(ab));
  });
}
