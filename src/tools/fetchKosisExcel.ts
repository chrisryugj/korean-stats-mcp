/**
 * KOSIS 파일 통계표(엑셀) 다운로드 + 파싱 도구
 *
 * OpenAPI 미지원 통계 (자치구 기본통계 등)는 KOSIS 사이트에 엑셀 파일로만 제공된다.
 * 광진구 기본통계 케이스:
 *   orgId=505, tblId=DT_505001_FILE2024, file_sn=1~14 (Ⅱ.토지·기후 ~ XV.공공행정·사법)
 *
 * 다운로드 3단계 (KOSIS nsibsHtmlSvc 내부 흐름):
 *   1) GET  fileStblView.do?in_org_id=...&in_tbl_id=...   → JSESSIONID 쿠키 + 파일 목록 HTML
 *   2) POST fileItmDownload.do (org_id, tbl_id, file_sn)  → {dwldFilePath, dwldFileNm} JSON
 *   3) POST dwldServerFile.do  (file_path, file_name echo)→ xlsx 바이너리
 *
 * 파싱: kordoc.parse() 가 XLSX → 마크다운 변환 (시트별 표)
 */

import { z } from 'zod';
// kordoc 파싱은 자식 프로세스에서 한다(utils/kordocParse.ts). 설치돼 있지 않은 배포에서는 안내 후 종료한다.
import { kordocAvailable, MAX_PARSE_BYTES, parseWithKordoc } from '../utils/kordocParse.js';
import { resolveDistrictFileTable } from '../utils/regions.js';
import { resolveFileSnByKeyword } from '../data/districtFileMap.js';
import { UpstreamError, toUpstreamError, rethrowIfUpstream } from '../utils/errorHandler.js';

const KOSIS_HOST = 'https://stat.kosis.kr';
const KOSIS_BASE = `${KOSIS_HOST}/nsibsHtmlSvc/fileView/FileStbl`;

/**
 * KOSIS stat.kosis.kr 콜드 호출 안정화 wrapper
 *
 * KOSIS 콜드 path에서 첫 호출이 timeout/ECONNRESET 으로 자주 실패한다.
 * KOSIS는 멱등 GET·세션 쿠키 기반 POST라 재시도 안전 (POST 부작용 없음 — 다운로드만).
 *
 * - timeout: 15s (cold path 여유)
 * - attempts: 3 (지수 백오프 800ms / 1600ms — 추가 대기 상한 ~2.4s)
 */
async function fetchWithRetry(url: string, init: RequestInit, attempts = 3): Promise<Response> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(15000),
      });
    } catch (e) {
      lastErr = e;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
  // 원인 코드와 호스트 이름만 남긴다 (URL 쿼리·원본 메시지 제외)
  throw toUpstreamError(lastErr, new URL(url).hostname);
}

/**
 * 응답 본문 읽기 — 받는 도중 연결이 끊기거나(undici 'terminated') 15초 시간 초과가 나도 업스트림 장애로 올린다.
 * fetchWithRetry 는 응답 헤더까지만 감싼다.
 */
async function readBody<T>(read: () => Promise<T>, url: string): Promise<T> {
  try {
    return await read();
  } catch (e) {
    throw toUpstreamError(e, new URL(url).hostname);
  }
}

/**
 * 기대한 형식이 아닌 응답(JSON 아님·다운로드 경로 누락·xlsx 아님) → 업스트림 장애 INVALID_RESPONSE.
 * 진단 스니펫은 서버 stderr 로그에만 남긴다 — URL·키·세션 값은 가리고, 응답 본문에는 싣지 않는다.
 */
function invalidResponse(url: string, what: string, snippet: string): UpstreamError {
  const host = new URL(url).hostname;
  const masked = snippet
    .replace(/https?:\/\/[^\s"'<>]+/gi, '<url>')
    .replace(/([\w.-]*(?:key|token|secret|pass|session|auth)[\w.-]*)=[^&\s"'<>;]*/gi, '$1=***')
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]+/gi, '$1 ***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  console.error(`[upstream] ${host} INVALID_RESPONSE ${what}: ${masked}`);
  return new UpstreamError('INVALID_RESPONSE', host);
}

export const fetchKosisExcelSchema = {
  name: 'fetch_kosis_excel',
  description: `[엑셀파싱] KOSIS 파일 통계표(엑셀 전용)를 다운로드·파싱해 마크다운 반환. quick_stats/quick_trend가 광역시도까지만 지원하므로 자치구 정밀 데이터·「작성중지통계」 등 파일 전용 통계는 이 도구로.

⚠️ 자치구 file 통계는 서울 자치구만 안정적 제공(광진구 orgId=505, 강남구 523 등, DT_{orgId}001_FILE{year} 형식). 부산·대구 등 비-서울 자치구는 다수 미제공(404) → get_statistics_data의 OpenAPI 경로 사용 권장.

사용 흐름:
1. listOnly=true로 파일 목록 조회 → fileSn + 파일명(Ⅲ.인구 등) 확인
2. fileSn 지정해 재호출 → 해당 파일 마크다운 반환. keyword를 주면 fileSn 자동 도출.

예시:
{ districtName: "광진구", listOnly: true }        // orgId/tblId 자동 도출
{ districtName: "강남구", fileSn: 3, year: 2024 }`,
  inputSchema: z.object({
    districtName: z
      .string()
      .optional()
      .describe('자치구·시·군 이름 (예: "광진구", "강남구"). 주어지면 orgId/tblId 자동 도출. 단독 사용 시 orgId/tblId 생략 가능.'),
    year: z.number().int().optional().describe('기준 연도 (예: 2024). districtName 사용시 적용. 기본은 현재 연도-1.'),
    orgId: z.string().optional().describe('파일 통계표 기관 ID (예: "505" = 서울특별시 광진구). districtName 있으면 무시.'),
    tblId: z.string().optional().describe('파일 통계표 ID (예: "DT_505001_FILE2024"). districtName 있으면 무시.'),
    fileSn: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('파일 일련번호 (1부터). listOnly=true 면 무시. keyword가 있으면 자동 도출돼 생략 가능.'),
    keyword: z
      .string()
      .optional()
      .describe('통계 키워드 (예: "인구", "고용률"). fileSn 미지정 시 파일 목록의 분야명과 매칭해 file_sn을 자치구별로 자동 도출.'),
    listOnly: z
      .boolean()
      .optional()
      .default(false)
      .describe('true면 파일 목록만 조회. 어느 file_sn을 받을지 결정할 때 먼저 호출.'),
  }),
};

export type FetchKosisExcelInput = z.infer<typeof fetchKosisExcelSchema.inputSchema>;

interface FileItem {
  file_sn: number;
  file_nm: string;
}

interface ExcelFetchResult {
  success: boolean;
  orgId: string;
  tblId: string;
  files?: FileItem[];
  fileSn?: number;
  fileName?: string;
  markdown?: string;
  fileType?: string;
  byteSize?: number;
  warnings?: string[];
  error?: string;
}

/**
 * Set-Cookie 헤더에서 "JSESSIONID=...; WMONID=...; ..." 형태로 추출
 * Node 20+ fetch는 getSetCookie() 지원. 폴백으로 set-cookie 헤더 단일 split.
 */
function extractCookies(res: Response): string {
  const sc =
    (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.()
    ?? (res.headers.get('set-cookie')?.split(/,(?=\s*[A-Za-z0-9_-]+=)/) ?? []);
  return sc
    .map((c) => c.split(';')[0].trim())
    .filter(Boolean)
    .join('; ');
}

/** 1단계: 파일 통계표 페이지 GET → 쿠키 + HTML */
async function fetchTableView(orgId: string, tblId: string): Promise<{ cookie: string; html: string }> {
  const url = `${KOSIS_BASE}/fileStblView.do?in_org_id=${encodeURIComponent(orgId)}&in_tbl_id=${encodeURIComponent(tblId)}`;
  const res = await fetchWithRetry(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 korea-stats-mcp',
      'Accept': 'text/html',
    },
  });
  // 404 = 그 연도 파일 통계표 미제공 — 호출 측이 다음 후보로 넘어간다 (업스트림 장애 아님)
  if (res.status === 404) throw new Error('fileStblView.do HTTP 404');
  if (!res.ok) throw new UpstreamError(`HTTP_${res.status}`, new URL(url).hostname);
  return { cookie: extractCookies(res), html: await readBody(() => res.text(), url) };
}

/**
 * HTML에서 파일 목록 추출
 * KOSIS는 `fn_fileitm_download('N')` 호출과 그 근처(보통 <li>의 텍스트)에 파일명을 둔다.
 *
 * 예시 구조:
 *   <li>
 *     <span class="...">Ⅲ.인구</span>
 *     <a href="javascript:file_prev_obj.fn_fileitm_download('3');">...</a>
 *   </li>
 */
function parseFileList(html: string): FileItem[] {
  const out: FileItem[] = [];
  const seen = new Set<number>();

  // 패턴 A: <li> 단위로 파일명 + sn 한 번에 묶기
  const liRx = /<li\b[^>]*>([\s\S]*?)<\/li>/g;
  let m: RegExpExecArray | null;
  while ((m = liRx.exec(html)) !== null) {
    const block = m[1];
    const snMatch = block.match(/fn_fileitm_download\s*\(\s*['"]?(\d+)['"]?\s*\)/);
    if (!snMatch) continue;
    const sn = parseInt(snMatch[1], 10);
    if (seen.has(sn)) continue;
    // 파일명 = li 안의 텍스트에서 태그·script 제거 후 가장 긴 의미있는 줄
    const text = block
      .replace(/<script[\s\S]*?<\/script>/g, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) continue;
    seen.add(sn);
    out.push({ file_sn: sn, file_nm: text.length > 80 ? text.slice(0, 80) + '…' : text });
  }

  // 패턴 B: <li>로 못 잡았으면 함수 호출만이라도 추출
  if (out.length === 0) {
    const rx = /fn_fileitm_download\s*\(\s*['"]?(\d+)['"]?\s*\)/g;
    while ((m = rx.exec(html)) !== null) {
      const sn = parseInt(m[1], 10);
      if (seen.has(sn)) continue;
      seen.add(sn);
      out.push({ file_sn: sn, file_nm: `file_sn=${sn}` });
    }
  }

  out.sort((a, b) => a.file_sn - b.file_sn);
  return out;
}

/** 2단계: fileItmDownload.do POST → {dwldFilePath, dwldFileNm} */
async function fetchDownloadInfo(
  orgId: string,
  tblId: string,
  fileSn: number,
  cookie: string
): Promise<{ dwldFilePath: string; dwldFileNm: string; dwldFileSize?: number; srvcNm?: string }> {
  const url = `${KOSIS_BASE}/fileItmDownload.do`;
  const body = new URLSearchParams({
    vw_cd: 'NULL',
    list_id: 'NULL',
    org_id: orgId,
    tbl_id: tblId,
    file_svc: '',
    file_sn: String(fileSn),
    conn_path: '',
  });
  const res = await fetchWithRetry(url, {
    method: 'POST',
    headers: {
      'User-Agent': 'Mozilla/5.0 korea-stats-mcp',
      'Cookie': cookie,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
    },
    body: body.toString(),
  });
  if (!res.ok) throw new UpstreamError(`HTTP_${res.status}`, new URL(url).hostname);
  // 본문을 텍스트로 먼저 받는다 — JSON 이 아니면 진단 스니펫을 남길 수 있게
  const text = await readBody(() => res.text(), url);
  let json: {
    resultMap?: { dwldFilePath?: string; dwldFileNm?: string; dwldFileSize?: number; srvcNm?: string };
    dwldFilePath?: string;
    dwldFileNm?: string;
    dwldFileSize?: number;
    srvcNm?: string;
  };
  try {
    json = JSON.parse(text) ?? {};
  } catch {
    throw invalidResponse(url, 'fileItmDownload.do JSON 아님', text);
  }
  // 응답 형식: { resultMap: { dwldFilePath, dwldFileNm, dwldFileSize }, baseinfo, success }
  // 일부 응답은 최상위에 직접 둘 수 있으므로 양쪽 모두 확인
  const path = json.resultMap?.dwldFilePath ?? json.dwldFilePath;
  const name = json.resultMap?.dwldFileNm ?? json.dwldFileNm;
  const size = json.resultMap?.dwldFileSize ?? json.dwldFileSize;
  const srvcNm = json.resultMap?.srvcNm ?? json.srvcNm;
  if (!path || !name) {
    throw invalidResponse(url, 'fileItmDownload.do 다운로드 경로 누락', JSON.stringify(json));
  }
  return { dwldFilePath: path, dwldFileNm: name, dwldFileSize: size, srvcNm };
}

/** 3단계: dwldServerFile.do POST → 실제 xlsx 바이너리 */
async function downloadFile(
  orgId: string,
  tblId: string,
  fileSn: number,
  info: { dwldFilePath: string; dwldFileNm: string; srvcNm?: string },
  cookie: string
): Promise<ArrayBuffer> {
  const url = `${KOSIS_BASE}/dwldServerFile.do`;
  const body = new URLSearchParams({
    org_id: orgId,
    tbl_id: tblId,
    file_sn: String(fileSn),
    img_yn: '',
    fileSvc: '',
    file_path: info.dwldFilePath,
    file_name: info.dwldFileNm,
    // KOSIS 가 2026-08-05 "웹취약수정"으로 dwldServerFile.do 에 srvcNm(2단계 응답값)을 요구한다.
    // 빠지면 xlsx 대신 eGovFrame 오류 페이지(2,392B)를 준다(2026-09-23 실측: 넣으면 140,110B xlsx).
    srvcNm: info.srvcNm ?? '',
  });
  const res = await fetchWithRetry(url, {
    method: 'POST',
    headers: {
      'User-Agent': 'Mozilla/5.0 korea-stats-mcp',
      'Cookie': cookie,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/octet-stream,*/*',
    },
    body: body.toString(),
  });
  if (!res.ok) throw new UpstreamError(`HTTP_${res.status}`, new URL(url).hostname);
  // Bound the decoded stream even when the server omits Content-Length.
  if (!res.body) throw invalidResponse(url, 'dwldServerFile.do', '');
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await readBody(() => reader.read(), url);
    if (done) break;
    size += value.byteLength;
    if (size > MAX_PARSE_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error(`파일 크기가 ${MAX_PARSE_BYTES / 1048576}MB를 초과했습니다 (code=FILE_TOO_LARGE)`);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const ab = bytes.buffer;
  // 매직바이트 확인 (xlsx = PK\x03\x04) — 200 인데 xlsx 가 아니면 오류 페이지(eGovFrame 등)
  const head = new Uint8Array(ab.slice(0, 4));
  if (!(head[0] === 0x50 && head[1] === 0x4b)) {
    const snippet = new TextDecoder('utf-8', { fatal: false }).decode(ab.slice(0, 500));
    throw invalidResponse(url, `dwldServerFile.do xlsx 아님 (${ab.byteLength}B)`, snippet);
  }
  return ab;
}

export async function fetchKosisExcel(input: FetchKosisExcelInput): Promise<ExcelFetchResult> {
  let effectiveFileSn = input.fileSn;
  try {
    // districtName 우선 — 자동 도출
    let orgId = input.orgId;
    let tblId = input.tblId;
    let tblIdCandidates: string[] = tblId ? [tblId] : [];

    if (input.districtName) {
      const resolved = await resolveDistrictFileTable(input.districtName, input.year);
      if (!resolved) {
        return {
          success: false,
          orgId: orgId ?? '',
          tblId: tblId ?? '',
          error: `자치구 "${input.districtName}" 의 파일통계표를 도출할 수 없습니다. 광역시도 매핑(DISTRICT_TO_PROVINCE)에 있는지 확인하세요.`,
        };
      }
      orgId = resolved.orgId;
      tblId = resolved.tblId;
      tblIdCandidates = resolved.tblIdCandidates;
    }

    if (!orgId || !tblId) {
      return {
        success: false,
        orgId: orgId ?? '',
        tblId: tblId ?? '',
        error: 'orgId·tblId 또는 districtName 중 하나는 반드시 지정해야 합니다.',
      };
    }

    // 1단계 — 페이지 GET (쿠키 + 파일 목록). year 후보 순회 (currentYear-1 → -2 → -3).
    let cookie: string | undefined;
    let html: string | undefined;
    let pickedTblId = tblId;
    const tried: string[] = [];
    for (const candidate of tblIdCandidates) {
      tried.push(candidate);
      try {
        const res = await fetchTableView(orgId, candidate);
        cookie = res.cookie;
        html = res.html;
        pickedTblId = candidate;
        break;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes('HTTP 404')) continue;
        throw e;
      }
    }
    tblId = pickedTblId;
    if (!cookie || !html) {
      // 모든 후보 404 — 해당 자치구는 KOSIS file 통계표 미제공
      const dn = input.districtName ?? '';
      return {
        success: false,
        orgId,
        tblId,
        error: `KOSIS 파일 통계표 미제공: ${dn ? `자치구 "${dn}"` : `orgId=${orgId}`} 에 해당하는 파일 통계표가 KOSIS 사이트에 없습니다.

시도한 tblId: ${tried.join(', ')}

대안 (OpenAPI 경로) — get_statistics_data 사용:
• Path A — 광역시도 기본통계: 해당 광역시도(예: 부산=202, 대구=203)의 구·군별 표 (DT_202, DT_B40001 등)에 regionName 지정
• Path B — 자치구 단독 OpenAPI: orgId=${orgId} tblId 시리즈 (DT_${orgId}xx_<chapter><nnnnnn> 형식)를 search_statistics 로 검색
• Path C — 국가데이터처 e-지방지표 (orgId=101, DT_1YL*) 에 regionName 지정

자치구별 file 통계표 제공 확정 자치구: 서울 25개 자치구 일부 (광진구 505, 강남구 523 등)`,
      };
    }
    const files = parseFileList(html);

    // fileSn 미지정 + keyword 주어지면 분야명 매칭으로 file_sn 동적 도출.
    // 통계연보 분야 순서가 자치구마다 달라 정적 file_sn 하드코딩이 깨지는 것을 방지.
    if (!effectiveFileSn && input.keyword && !input.listOnly) {
      const resolved = resolveFileSnByKeyword(files, input.keyword);
      if (resolved == null) {
        return {
          success: false,
          orgId,
          tblId,
          files,
          error: `통계연보 분야 매칭 실패: "${input.keyword}"에 해당하는 분야 파일을 ${input.districtName ?? `orgId=${orgId}`} 통계연보 ${files.length}개 파일에서 찾지 못했습니다 (자치구별 분야 구성 상이).`,
        };
      }
      effectiveFileSn = resolved;
    }

    if (input.listOnly || !effectiveFileSn) {
      return {
        success: true,
        orgId,
        tblId,
        files,
        warnings: files.length === 0 ? ['파일 목록 파싱 실패 — file_sn=1부터 직접 시도해보세요.'] : undefined,
      };
    }

    const fileMeta = files.find((f) => f.file_sn === effectiveFileSn);

    // 2단계 — 다운로드 정보
    const info = await fetchDownloadInfo(orgId, tblId, effectiveFileSn, cookie);

    // 3단계 — 실제 파일 (xlsx 가 아니면 downloadFile 이 업스트림 장애로 던진다)
    const ab = await downloadFile(orgId, tblId, effectiveFileSn, info, cookie);

    // kordoc 파싱 (XLSX → 마크다운). 원격 배포에선 미설치라 안내 후 종료.
    if (!kordocAvailable()) {
      return {
        success: false,
        orgId,
        tblId,
        fileSn: effectiveFileSn,
        fileName: fileMeta?.file_nm ?? info.dwldFileNm,
        byteSize: ab.byteLength,
        error: 'kordoc 모듈이 설치돼 있지 않습니다. 자치구 .xlsx 파일 파싱은 로컬 설치(pnpm install)에서만 지원됩니다. 원격 MCP에서는 search_statistics / get_statistics_data 사용.',
      };
    }
    const result = await parseWithKordoc(ab);

    if (!result.success) {
      return {
        success: false,
        orgId,
        tblId,
        fileSn: effectiveFileSn,
        fileName: fileMeta?.file_nm ?? info.dwldFileNm,
        byteSize: ab.byteLength,
        error: `kordoc 파싱 실패: ${result.error ?? '알 수 없음'} (code=${result.code ?? '?'})`,
      };
    }

    return {
      success: true,
      orgId,
      tblId,
      fileSn: effectiveFileSn,
      fileName: fileMeta?.file_nm ?? info.dwldFileNm,
      fileType: result.fileType,
      byteSize: ab.byteLength,
      markdown: result.markdown,
      warnings: result.warnings,
    };
  } catch (e) {
    rethrowIfUpstream(e);
    return {
      success: false,
      orgId: input.orgId ?? '',
      tblId: input.tblId ?? '',
      fileSn: effectiveFileSn,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}
