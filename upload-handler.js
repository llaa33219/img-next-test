// ==============================
// 업로드 처리 관리
// ==============================

import { handleImageCensorship, handleVideoCensorship } from './censorship.js';
import { generateUniqueCode } from './utils.js';

// 확장자 → MIME 매핑 (브라우저가 MIME을 비워 보내거나 application/octet-stream으로 보낼 때의 폴백)
const IMAGE_EXTENSION_TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', heic: 'image/heic', heif: 'image/heif', jxl: 'image/jxl', bmp: 'image/bmp',
  tif: 'image/tiff', tiff: 'image/tiff', ico: 'image/x-icon', svg: 'image/svg+xml', psd: 'image/vnd.adobe.photoshop'
};
const VIDEO_EXTENSION_TYPES = {
  mp4: 'video/mp4', m4v: 'video/x-m4v', webm: 'video/webm', ogg: 'video/ogg', ogv: 'video/ogg',
  avi: 'video/x-msvideo', mov: 'video/quicktime', mkv: 'video/x-matroska', flv: 'video/x-flv',
  wmv: 'video/x-ms-wmv', ts: 'video/mp2t', mts: 'video/mp2t', m2ts: 'video/mp2t',
  '3gp': 'video/3gpp', '3g2': 'video/3gpp2', mpg: 'video/mpeg', mpeg: 'video/mpeg'
};
const AUDIO_EXTENSION_TYPES = ['mp3', 'wav', 'flac', 'm4a', 'aac', 'opus'];
const GENERIC_TYPES = ['', 'application/octet-stream'];

// 파일 1개당 업로드 상한
const MAX_FILE_BYTES = 500 * 1024 * 1024;

function fileExtension(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name || '');
  return m ? m[1].toLowerCase() : '';
}

/**
 * 업로드 파일을 image / video / audio / unsupported 로 분류하고 저장용 contentType을 정한다
 * @param {File} file
 * @returns {{kind:string, contentType:string}} - kind: 'image'|'video'|'audio'|'unsupported'
 */
function classifyUploadFile(file) {
  const type = (file.type || '').toLowerCase();
  const extension = fileExtension(file.name);

  if (type.startsWith('image/')) return { kind: 'image', contentType: type };
  if (type.startsWith('video/')) return { kind: 'video', contentType: type };
  if (type.startsWith('audio/')) return { kind: 'audio', contentType: type };

  // MIME이 비었거나 범용 값이면 확장자로 판단한다
  if (GENERIC_TYPES.includes(type)) {
    if (IMAGE_EXTENSION_TYPES[extension]) return { kind: 'image', contentType: IMAGE_EXTENSION_TYPES[extension] };
    if (VIDEO_EXTENSION_TYPES[extension]) return { kind: 'video', contentType: VIDEO_EXTENSION_TYPES[extension] };
    if (AUDIO_EXTENSION_TYPES.includes(extension)) return { kind: 'audio', contentType: `audio/${extension}` };
  }

  return { kind: 'unsupported', contentType: type };
}
/**
 * 메인 업로드 처리 함수
 * @param {Request} request - 요청 객체
 * @param {Object} env - 환경 변수
 * @returns {Response} - 응답 객체
 */
export async function handleUpload(request, env) {
  const formData = await request.formData();
  const files = formData.getAll('file');
  let customName = formData.get('customName');

  if (!files || files.length === 0) {
    return new Response(JSON.stringify({ success: false, error: '파일이 제공되지 않았습니다.' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  // 1개 파일당 500MB 상한
  for (const file of files) {
    if (file.size > MAX_FILE_BYTES) {
      return new Response(JSON.stringify({ success: false, error: '파일 크기가 500MB를 초과하여 업로드할 수 없습니다.' }), {
        status: 400, headers: { 'Content-Type': 'application/json' }
      });
    }
  }

  // 이미지/영상이면 모든 형식 허용. 검열 입력 변환은 컨테이너(MediaConverter)가 수행한다.
  // MIME이 비었거나 application/octet-stream이면 확장자로 분류한다.
  const classified = new Map();
  for (const file of files) {
    const { kind, contentType } = classifyUploadFile(file);
    if (kind === 'audio') {
      return new Response(JSON.stringify({ success: false, error: '오디오 파일은 지원하지 않습니다. 이미지 또는 영상 파일을 업로드해주세요.' }), {
        status: 400, headers: { 'Content-Type': 'application/json' }
      });
    }
    if (kind === 'unsupported') {
      return new Response(JSON.stringify({ success: false, error: '이미지 또는 영상 파일만 업로드할 수 있습니다.' }), {
        status: 400, headers: { 'Content-Type': 'application/json' }
      });
    }
    classified.set(file, { kind, contentType });
  }

  // 1) 검열 - 다중 업로드시 실패한 파일 수집, 단일 업로드시 즉시 중단
  console.log(`[검열 시작] ${files.length}개 파일 검열 시작`);
  const validFiles = [];
  const failedFiles = [];

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    console.log(`[검열 진행] ${i + 1}/${files.length} - ${file.name || 'Unknown'}, ${classified.get(file).kind}, ${(file.size / 1024 / 1024).toFixed(2)}MB`);

    try {
      // 분류된 kind 기준으로 검열 경로 선택 (MIME이 비어 있어도 확장자 분류 결과를 따른다)
      const { kind } = classified.get(file);
      const r = kind === 'image'
        ? await handleImageCensorship(file, env)
        : await handleVideoCensorship(file, env);

      if (!r.ok) {
        console.log(`[검열 실패] ${i + 1}번째 파일에서 검열 실패`);
        // 기존 응답에서 에러 메시지 추출
        let errorMessage = '알 수 없는 오류';
        try {
          const responseText = await r.response.text();
          const errorData = JSON.parse(responseText);
          errorMessage = errorData.error || errorMessage;
        } catch (e) {
          console.log('에러 메시지 파싱 실패:', e);
        }

        const fileInfo = {
          index: i + 1,
          name: file.name || 'Unknown',
          error: errorMessage
        };
        failedFiles.push(fileInfo);

        // 단일 파일 업로드시에만 즉시 중단
        if (files.length === 1) {
          return new Response(JSON.stringify({
            success: false,
            error: `파일 검열 실패: ${errorMessage}`
          }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }
      } else {
        console.log(`[검열 통과] ${i + 1}번째 파일 검열 통과`);
        validFiles.push({ file, index: i + 1, contentType: classified.get(file).contentType });
      }
    } catch (e) {
      console.log(`[검열 오류] ${i + 1}번째 파일 검열 중 오류:`, e);
      const fileInfo = {
        index: i + 1,
        name: file.name || 'Unknown',
        error: `검열 중 오류: ${e.message}`
      };
      failedFiles.push(fileInfo);

      // 단일 파일 업로드시에만 즉시 중단
      if (files.length === 1) {
        return new Response(JSON.stringify({
          success: false,
          error: `파일 검열 중 오류: ${e.message}`
        }), { status: 500, headers: { 'Content-Type': 'application/json' } });
      }
    }
  }

  console.log(`[검열 완료] ${validFiles.length}개 파일 검열 통과, ${failedFiles.length}개 파일 실패`);

  // 모든 파일이 실패한 경우
  if (validFiles.length === 0) {
    return new Response(JSON.stringify({
      success: false,
      error: '모든 파일이 검열에 실패했습니다.',
      failedFiles: failedFiles
    }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  }

  // 2) R2 업로드 - 검열 통과한 파일들만 업로드
  let codes = [];
  const uploadSuccessFiles = [];
  const uploadFailedFiles = [];

  if (customName && validFiles.length === 1) {
    customName = customName.replace(/ /g, "_");
    try {
      if (await env.IMAGES.get(customName)) {
        return new Response(JSON.stringify({
          success: false,
          error: '이미 사용 중인 이름입니다. 다른 이름을 선택해주세요.'
        }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      console.log(`[R2 업로드] 커스텀 이름으로 업로드 시작: ${customName}`);
      await env.IMAGES.put(customName, validFiles[0].file.stream(), {
        httpMetadata: { contentType: validFiles[0].contentType },
        size: validFiles[0].file.size
      });
      codes.push(customName);
      uploadSuccessFiles.push({
        index: validFiles[0].index,
        name: validFiles[0].file.name || 'Unknown',
        code: customName
      });
      console.log(`[R2 업로드] 커스텀 이름 업로드 완료: ${customName}`);
    } catch (e) {
      console.log(`[R2 업로드 실패] 커스텀 이름 업로드 오류:`, e);
      return new Response(JSON.stringify({
        success: false,
        error: `파일 업로드 실패: ${e.message}`
      }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    }
  } else {
    console.log(`[R2 업로드] ${validFiles.length}개 파일 업로드 시작`);
    for (let i = 0; i < validFiles.length; i++) {
      const { file, index, contentType } = validFiles[i];
      try {
        console.log(`[R2 업로드] ${i + 1}/${validFiles.length} - ${file.name || 'Unknown'} 업로드 중...`);
        const code = await generateUniqueCode(env);
        await env.IMAGES.put(code, file.stream(), {
          httpMetadata: { contentType },
          size: file.size
        });
        codes.push(code);
        uploadSuccessFiles.push({
          index: index,
          name: file.name || 'Unknown',
          code: code
        });
        console.log(`[R2 업로드] ${i + 1}/${validFiles.length} - 업로드 완료: ${code}`);
      } catch (e) {
        console.log(`[R2 업로드 실패] ${index}번째 파일 업로드 오류:`, e);
        uploadFailedFiles.push({
          index: index,
          name: file.name || 'Unknown',
          error: `업로드 실패: ${e.message}`
        });

        // 단일 파일 업로드시에만 즉시 중단
        if (validFiles.length === 1) {
          return new Response(JSON.stringify({
            success: false,
            error: `파일 업로드 실패: ${e.message}`
          }), { status: 500, headers: { 'Content-Type': 'application/json' } });
        }
      }
    }
    console.log(`[R2 업로드] ${uploadSuccessFiles.length}개 파일 업로드 성공, ${uploadFailedFiles.length}개 파일 업로드 실패`);
  }

  // 모든 업로드가 실패한 경우
  if (codes.length === 0) {
    return new Response(JSON.stringify({
      success: false,
      error: '모든 파일 업로드에 실패했습니다.',
      failedFiles: [...failedFiles, ...uploadFailedFiles]
    }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  }

  const host = request.headers.get('host') || 'example.com';
  const finalUrl = codes.length > 0 ? `https://${host}/${codes.join(",")}` : null;
  const rawUrls = codes.map(code => `https://${host}/${code}?raw=1`);
  console.log(">>> 업로드 완료 =>", finalUrl);

  // 전체 실패한 파일 목록 (검열 실패 + 업로드 실패)
  const allFailedFiles = [...failedFiles, ...uploadFailedFiles];

  // API 응답에 성공/실패 정보 포함
  const responseData = {
    success: codes.length > 0,
    url: finalUrl,
    rawUrls: rawUrls,
    codes: codes,
    uploadedFiles: uploadSuccessFiles,
    totalFiles: files.length,
    successCount: uploadSuccessFiles.length,
    failureCount: allFailedFiles.length
  };

  // 실패한 파일이 있으면 추가 정보 포함
  if (allFailedFiles.length > 0) {
    responseData.failedFiles = allFailedFiles;
    responseData.message = `${uploadSuccessFiles.length}개 파일 업로드 성공, ${allFailedFiles.length}개 파일 실패`;
  }

  return new Response(JSON.stringify(responseData), {
    headers: { 'Content-Type': 'application/json' }
  });
}

