/**
 * KOSIS 파일 통계표(xlsx) 파싱 자식 프로세스 (kordocParse.ts 의 parseInChild 가 띄운다).
 * 파일 바이트를 받아 한 번 파싱하고 결과를 보낸 뒤 끝난다. 파싱에 쓴 메모리는 프로세스와 함께 반납된다.
 */
process.once('message', async (data: Uint8Array) => {
  let reply: Record<string, unknown>;
  try {
    const { parse } = await import('kordoc' as string);
    const r = await parse(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    reply = {
      success: !!r.success,
      fileType: r.fileType,
      markdown: r.markdown,
      error: r.error,
      code: r.code,
      warnings: r.warnings?.map((w: { message: string }) => w.message),
    };
  } catch (e) {
    reply = { success: false, error: e instanceof Error ? e.message : String(e) };
  }
  process.send!(reply, () => process.exit(0));
});
