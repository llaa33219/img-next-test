// ==============================
// Worker → 미디어 변환 컨테이너 클라이언트
// ==============================

// 컨테이너 인스턴스 풀 크기 (고정 풀, 자동 스케일링 아님)
const INSTANCE_COUNT = 3;
const CONVERT_URL = 'https://container/convert';

/**
 * 파일을 clef-omni 검열 입력 규격으로 변환한다.
 * 디코딩/리사이즈/인코딩은 Worker가 아니라 컨테이너의 변환 서버(container/server.mjs)가 수행한다.
 *
 * 서버 계약:
 *   POST /convert  multipart(file, mode, targetBytes?, maxSeconds?)
 *   → 200 { success:true, kind, mimeType, duration, width, height,
 *           parts:[{ base64, mimeType, duration, bytes }] }
 *   → 400 { success:false, error, code } / 413 / 500
 *
 * @param {File} file - 원본 파일
 * @param {Object} env - 환경 변수 (env.MEDIA_CONVERTER 바인딩 필요)
 * @param {Object} options - { mode:'censor-image'|'censor-video', targetBytes?, maxSeconds? }
 * @returns {Promise<Object>} - { kind, mimeType, duration, width, height, parts }
 */
export async function convertForCensorship(file, env, { mode, targetBytes, maxSeconds }) {
  if (!env.MEDIA_CONVERTER) {
    throw new Error('미디어 변환 컨테이너 바인딩(MEDIA_CONVERTER)이 설정되지 않았습니다.');
  }

  const formData = new FormData();
  formData.append('file', file);
  formData.append('mode', mode);
  if (targetBytes !== undefined && targetBytes !== null) {
    formData.append('targetBytes', String(targetBytes));
  }
  if (maxSeconds !== undefined && maxSeconds !== null) {
    formData.append('maxSeconds', String(maxSeconds));
  }

  const index = Math.floor(Math.random() * INSTANCE_COUNT);
  const response = await env.MEDIA_CONVERTER
    .getByName(`convert-${index}`)
    .fetch(new Request(CONVERT_URL, { method: 'POST', body: formData }));

  let result = null;
  try {
    result = await response.json();
  } catch (e) {
    console.log('[미디어 변환] 컨테이너 응답을 JSON으로 해석할 수 없음');
  }

  if (!response.ok || result?.success !== true) {
    const fallback = `미디어 변환에 실패했습니다. (HTTP ${response.status})`;
    const message = typeof result?.error === 'string' && result.error ? result.error : fallback;
    console.log(`[미디어 변환] 실패 - status=${response.status}, code=${result?.code ?? '-'}, error=${message}`);
    throw new Error(message);
  }

  // 응답 계약 검증 — 형식이 어긋난 결과는 검열 입력으로 쓸 수 없으므로 예외로 전환(fail-closed)
  if (!Array.isArray(result.parts) || result.parts.length === 0) {
    throw new Error('미디어 변환 결과(parts)가 비어 있습니다.');
  }
  for (const part of result.parts) {
    if (typeof part?.base64 !== 'string' || part.base64.length === 0) {
      throw new Error('미디어 변환 결과의 base64 데이터가 올바르지 않습니다.');
    }
    if (typeof part?.mimeType !== 'string' || part.mimeType.length === 0) {
      throw new Error('미디어 변환 결과의 mimeType이 올바르지 않습니다.');
    }
    if (typeof part?.bytes !== 'number' || !Number.isFinite(part.bytes) || part.bytes <= 0) {
      throw new Error('미디어 변환 결과의 bytes가 올바르지 않습니다.');
    }
  }
  if (typeof result.mimeType !== 'string' || result.mimeType.length === 0) {
    throw new Error('미디어 변환 결과의 mimeType이 올바르지 않습니다.');
  }

  return {
    kind: result.kind,
    mimeType: result.mimeType,
    duration: result.duration,
    width: result.width,
    height: result.height,
    parts: result.parts
  };
}
