/**
 * kordoc 파싱 자식 프로세스 배관(2026-12-03): 같은 프로세스에서 파싱하면 큰 문서 하나에 이벤트 루프가 막혀
 * 통합 호스트 헬스체크가 서버를 강제 재시작한다. 결과 받기·비정상 종료·시간 초과·크기 상한·빌드 포함 여부.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseInChild, parseWithKordoc, MAX_PARSE_BYTES } from '../../src/utils/kordocParse.js';

const dir = mkdtempSync(join(tmpdir(), 'stats-kordoc-child-'));
const script = (name: string, body: string): string => {
  const p = join(dir, name);
  writeFileSync(p, body);
  return p;
};

describe('parseInChild', () => {
  it('자식이 보낸 결과를 돌려준다', async () => {
    const echo = script('echo.mjs', `process.once('message', d => { console.log('stdout 은 버린다'); process.send({ success: true, fileType: 'xlsx', markdown: 'bytes=' + d.byteLength }, () => process.exit(0)) })`);
    expect(await parseInChild(echo, new Uint8Array([1, 2, 3]).buffer, 10_000)).toEqual({ success: true, fileType: 'xlsx', markdown: 'bytes=3' });
  });

  it('자식이 결과 없이 끝나면 실패', async () => {
    const crash = script('crash.mjs', `process.once('message', () => process.exit(3))`);
    const r = await parseInChild(crash, new ArrayBuffer(4), 10_000);
    expect(r).toMatchObject({ success: false, code: 'PARSE_PROCESS' });
  });

  it('시간 상한을 넘기면 자식을 내리고 실패, 본 프로세스 타이머는 돈다', async () => {
    const hang = script('hang.mjs', `process.once('message', () => { const t = Date.now(); while (Date.now() - t < 60000) {} })`);
    let ticks = 0;
    const iv = setInterval(() => ticks++, 20);
    const r = await parseInChild(hang, new ArrayBuffer(4), 400);
    clearInterval(iv);
    expect(r).toMatchObject({ success: false, code: 'PARSE_TIMEOUT' });
    expect(ticks).toBeGreaterThanOrEqual(5);
  });
});

describe('parseWithKordoc', () => {
  it('크기 상한을 넘는 파일은 파싱하지 않는다', async () => {
    const r = await parseWithKordoc(new ArrayBuffer(MAX_PARSE_BYTES + 1));
    expect(r).toMatchObject({ success: false, code: 'FILE_TOO_LARGE' });
  });

  it('빌드(tsc)가 자식 프로세스 스크립트를 낸다 — 빠지면 같은 프로세스 파싱으로 돌아간다', () => {
    const cfg = readFileSync(new URL('../../tsconfig.json', import.meta.url), 'utf8');
    expect(cfg).toMatch(/"rootDir":\s*"\.\/src"/);
    expect(readFileSync(new URL('../../src/utils/kordoc-parse-child.ts', import.meta.url), 'utf8')).toContain("process.once('message'");
  });
});
