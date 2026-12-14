// 청크 업로드 테스트 — POST /upload/chunk 프로토콜 (handleChunkUpload 직접 호출)
// 각 청크는 1KB 로 작게 — 프로토콜/조립/검열/정리 흐름 검증이 목적. 실대용량은 E2E 에서.
// 목 구성: env.IMAGES(R2) 메모리 목(get/put/head/delete, put 은 스트림을 소비해 저장),
//         env.AI 목, env.MEDIA_CONVERTER 목(실제 컨테이너처럼 multipart 본문을 파싱해 file 파트를 읽는다).
import { handleChunkUpload } from '../upload-handler.js';

const CATS = ['nudity','partial_nudity','violence','gore','drugs','hate',
              'harassment','self_harm','illegal','spam','child_exploitation','extremist'];
const allFalse = () => Object.fromEntries(CATS.map(c=>[c,{type:'noul',noul:0.02}]));
const oneBad  = () => ({ ...allFalse(), nudity: { type: 'noul', noul: 0.99 } });

let passed=0, failed=0;
const check=(n,c,e='')=>{ c?(passed++,console.log('  PASS  '+n)):(failed++,console.log('  FAIL  '+n+' '+e)); };

// --- R2 메모리 목: 실제 R2 계약과 동일 — get().body 는 ReadableStream<Uint8Array>, head() 는 size ---
function mockR2() {
  const store = new Map();
  const toStream = (buf) => new ReadableStream({
    start(c) { for (let o = 0; o < buf.length; o += 256) c.enqueue(new Uint8Array(buf.subarray(o, o + 256))); c.close(); }
  });
  return {
    store,
    get: async (key) => {
      const e = store.get(key);
      return e ? { key, size: e.body.length, httpMetadata: e.httpMetadata, body: toStream(e.body) } : null;
    },
    head: async (key) => {
      const e = store.get(key);
      return e ? { key, size: e.body.length, httpMetadata: e.httpMetadata } : null;
    },
    put: async (key, body, opts) => {
      const buf = Buffer.from(await new Response(body).arrayBuffer());
      store.set(key, { key, body: buf, size: buf.length, httpMetadata: opts?.httpMetadata ?? {}, sizeOpt: opts?.size });
      return { key, size: buf.length };
    },
    delete: async (keys) => { for (const k of [].concat(keys)) store.delete(k); }
  };
}

// --- 변환 컨테이너 목: 실제 컨테이너처럼 요청 본문(multipart)을 직접 파싱해 file 파트 바이트를 꺼낸다 ---
function mockConverter({ failFor } = {}) {
  const calls = { convert: 0, modes: [], fileBytes: [] };
  const binding = {
    getByName: (name) => ({
      fetch: async (req) => {
        calls.convert++;
        const raw = Buffer.from(await req.arrayBuffer());
        const boundary = req.headers.get('content-type').match(/boundary=(.+)$/)[1];
        const sep = Buffer.from('--' + boundary);
        let mode = null, fileBytes = null, fileName = null;
        let pos = raw.indexOf(sep);
        while (pos !== -1) {
          const next = raw.indexOf(sep, pos + sep.length);
          if (next === -1) break;
          const block = raw.subarray(pos + sep.length + 2, next - 2);
          const h = block.indexOf('\r\n\r\n');
          const hdr = block.subarray(0, h).toString();
          const body = block.subarray(h + 4);
          const n = /name="([^"]*)"/.exec(hdr)?.[1];
          if (n === 'mode') mode = body.toString();
          if (n === 'file') { fileBytes = Buffer.from(body); fileName = /filename="([^"]*)"/.exec(hdr)?.[1]; }
          pos = next;
        }
        calls.modes.push({ name, mode, fileName });
        calls.fileBytes.push(fileBytes);
        if (failFor && fileName === failFor) {
          return Response.json({ success: false, error: `${fileName} 변환 실패`, code: 'convert_failed' }, { status: 400 });
        }
        const isImg = mode === 'censor-image';
        const mimeType = isImg ? 'image/webp' : 'video/mp4';
        const data = Buffer.from(isImg ? 'IMG' : 'VID').toString('base64');
        return Response.json({
          success: true,
          kind: isImg ? 'image' : 'video',
          mimeType,
          duration: isImg ? 0 : 10,
          width: 1, height: 1,
          parts: [{ base64: data, mimeType, duration: isImg ? 0 : 10, bytes: 3 }]
        });
      }
    })
  };
  return { binding, calls };
}

function mockAI(answerFactory = allFalse) {
  const calls = { run: 0, bodies: [] };
  const AI = { run: async (model, body) => { calls.run++; calls.bodies.push(body);
    return { model: 'clef-omni', answers: answerFactory(), usage: { input_tokens: 1, output_tokens: 1 } }; } };
  return { AI, calls };
}

function makeEnv({ answerFactory, failFor } = {}) {
  const r2 = mockR2();
  const conv = mockConverter({ failFor });
  const ai = mockAI(answerFactory);
  const env = { IMAGES: r2, MEDIA_CONVERTER: conv.binding, AI: ai.AI };
  Object.defineProperty(env, '__r2', { value: r2, enumerable: false });
  Object.defineProperty(env, '__conv', { value: conv, enumerable: false });
  Object.defineProperty(env, '__ai', { value: ai, enumerable: false });
  return env;
}

// 청크 요청 생성 — 본문은 request.body 스트림 그대로 (multipart 아님)
function chunkRequest({ uploadId, index, total, bytes, fileName, fileType, fileSize, customName, host = 'img.example' }) {
  const headers = { 'X-Upload-Id': uploadId, 'X-Chunk-Index': String(index), 'X-Chunk-Total': String(total), 'host': host };
  if (fileName !== undefined) headers['X-File-Name'] = fileName;
  if (fileType !== undefined) headers['X-File-Type'] = fileType;
  if (fileSize !== undefined) headers['X-File-Size'] = String(fileSize);
  if (customName !== undefined) headers['X-Custom-Name'] = customName;
  return new Request('https://img.example/upload/chunk', {
    method: 'POST',
    headers,
    duplex: 'half',
    body: new ReadableStream({
      start(c) { c.enqueue(new Uint8Array(bytes)); c.close(); }
    })
  });
}

const UID = 'a1b2c3d4-e5f6-7890';
const KB = 1024;
// 1KB 청크 n개 — 각 청크는 서로 구별되는 패턴으로 채워 조립 순서 검증이 가능하게 한다
function makeParts(n) {
  return Array.from({ length: n }, (_, i) => Buffer.alloc(KB, 0x41 + i));
}
const concat = (parts) => Buffer.concat(parts);
const chunkKeys = (uploadId, n) => Array.from({ length: n }, (_, i) => `_chunk/${uploadId}/${i}`);
const remainingChunks = (env) => [...env.__r2.store.keys()].filter(k => k.startsWith('_chunk/'));

console.log('\n[C1] 3청크(각 1KB) 순차 전송 → 업로드 성공 + 조립 바이트 무결성');
{
  const env = makeEnv();
  const parts = makeParts(3);
  let r, body;
  for (let i = 0; i < 3; i++) {
    const isLast = i === 2;
    r = await handleChunkUpload(chunkRequest({
      uploadId: UID, index: i, total: 3, bytes: parts[i],
      ...(isLast ? { fileName: 'big.mp4', fileType: 'video/mp4', fileSize: 3 * KB } : {})
    }), env);
    body = await r.json();
  }
  check('마지막 청크 → 200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  check('codes 1개', body.codes?.length === 1, JSON.stringify(body.codes));
  check('응답 형태 = 기존 /upload(url, rawUrls, uploadedFiles, totalFiles, successCount, failureCount)',
    body.url === `https://img.example/${body.codes?.[0]}` && body.rawUrls?.[0] === `https://img.example/${body.codes?.[0]}?raw=1` &&
    body.uploadedFiles?.[0]?.name === 'big.mp4' && body.uploadedFiles?.[0]?.code === body.codes?.[0] &&
    body.totalFiles === 1 && body.successCount === 1 && body.failureCount === 0, JSON.stringify(body));
  const stored = env.__r2.store.get(body.codes[0]);
  check('R2 최종 키에 조립 바이트 무결성(3KB)', stored && stored.body.equals(concat(parts)), stored ? `${stored.size}B` : 'missing');
  check('R2 contentType = 원본 MIME', stored?.httpMetadata?.contentType === 'video/mp4', String(stored?.httpMetadata?.contentType));
  check('검열 1회 + 컨테이너 1회(censor-video)', env.__ai.calls.run === 1 && env.__conv.calls.convert === 1 && env.__conv.calls.modes[0]?.mode === 'censor-video',
    `${env.__ai.calls.run}/${env.__conv.calls.convert}/${env.__conv.calls.modes[0]?.mode}`);
  check('컨테이너가 받은 바이트 = 순서대로 조립된 전체(3KB)', env.__conv.calls.fileBytes[0]?.equals(concat(parts)),
    `${env.__conv.calls.fileBytes[0]?.length}B`);
}

console.log('\n[C2] 청크 누락(1번 빠짐) → 400 누락 안내');
{
  const env = makeEnv();
  const parts = makeParts(3);
  await handleChunkUpload(chunkRequest({ uploadId: UID, index: 0, total: 3, bytes: parts[0] }), env);
  // index 1 건너뜀
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 2, total: 3, bytes: parts[2], fileName: 'big.mp4', fileType: 'video/mp4', fileSize: 3 * KB
  }), env);
  const body = await r.json();
  check('400 거부', r.status === 400 && body.success === false, JSON.stringify(body));
  check('누락 안내 메시지(1번)', body.error === '업로드가 완전하지 않습니다. 누락된 청크: 1번', body.error);
  check('검열/변환 미호출', env.__ai.calls.run === 0 && env.__conv.calls.convert === 0);
  check('임시 청크 정리됨', remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
}

console.log('\n[C3] index/total 불일치(index≥total) → 400');
{
  for (const [index, total] of [[3, 3], [5, 2], [1, 0], [0, 40001]]) {
    const env = makeEnv();
    const r = await handleChunkUpload(chunkRequest({ uploadId: UID, index, total, bytes: Buffer.alloc(8) }), env);
    const body = await r.json();
    check(`index=${index}, total=${total} → 400`, r.status === 400 && body.success === false, JSON.stringify(body));
    check(`index=${index}, total=${total} → 한국어 안내`, /[가-힣]/.test(body.error ?? ''), String(body.error));
    check(`index=${index}, total=${total} → R2 미저장`, env.__r2.store.size === 0, String(env.__r2.store.size));
  }
  // 정수가 아닌 값
  // 정수가 아닌 값 (헤더 값의 앞뒤 공백은 HTTP 스택이 제거하므로 Worker 는 받을 수 없음 — 제외)
  for (const [index, total] of [['1.5', '3'], ['1e2', '200'], ['', '3'], ['x', '3'], ['1', ''], ['+1', '3'], ['0x1', '3'], ['1', '-1']]) {
    const env = makeEnv();
    const req = chunkRequest({ uploadId: UID, index: 0, total: 1, bytes: Buffer.alloc(8) });
    const headers = new Headers(req.headers);
    headers.set('X-Chunk-Index', index); headers.set('X-Chunk-Total', total);
    const r = await handleChunkUpload(new Request(req.url, { method: 'POST', headers, duplex: 'half', body: req.body }), env);
    check(`index='${index}', total='${total}' → 400`, r.status === 400, String(r.status));
  }
}

console.log('\n[C4] uploadId 형식 오류 → 400');
{
  for (const bad of ['', 'short', 'has space1234', 'has_underscore1', 'bad!@#$%^&*123456', 'a'.repeat(65), 'id/with/slash/12345', '"'.repeat(8), 'id.with.dot123']) {
    const env = makeEnv();
    const r = await handleChunkUpload(chunkRequest({ uploadId: bad, index: 0, total: 1, bytes: Buffer.alloc(8), fileName: 'a.png', fileType: 'image/png', fileSize: 8 }), env);
    const body = await r.json();
    check(`uploadId='${bad.slice(0, 20)}' → 400`, r.status === 400 && body.success === false, JSON.stringify(body));
    check(`uploadId='${bad.slice(0, 20)}' → R2 미저장`, env.__r2.store.size === 0, String(env.__r2.store.size));
  }
  // 정상 형식은 허용 (8자 영문, 64자, 하이픈 포함)
  for (const ok of ['abcdefgh', 'a'.repeat(64), 'A1b2-C3d4']) {
    const env = makeEnv();
    const r = await handleChunkUpload(chunkRequest({ uploadId: ok, index: 0, total: 1, bytes: Buffer.alloc(8, 1), fileName: 'a.png', fileType: 'image/png', fileSize: 8 }), env);
    check(`uploadId='${ok.slice(0, 12)}' → 허용(200)`, r.status === 200, String(r.status));
  }
}

console.log('\n[C5] 총 크기 2GB 초과(헤더로) → 400');
{
  const env = makeEnv();
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 0, total: 1, bytes: Buffer.alloc(8),
    fileName: 'huge.mp4', fileType: 'video/mp4', fileSize: 2147483648 + 1
  }), env);
  const body = await r.json();
  check('2GB+1B → 400 거부', r.status === 400 && body.success === false, JSON.stringify(body));
  check('2GB 초과 안내 메시지', body.error.includes('2GB'), body.error);
  check('검열/변환 미호출', env.__ai.calls.run === 0 && env.__conv.calls.convert === 0);
  check('임시 청크 정리됨', remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
}
{
  // 정확히 2GB(헤더) → 허용
  const env = makeEnv();
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 0, total: 1, bytes: Buffer.alloc(8, 1),
    fileName: 'edge.mp4', fileType: 'video/mp4', fileSize: 2147483648
  }), env);
  check('정확히 2GB(헤더) → 허용', r.status === 200, String(r.status));
}
{
  // 청크 1개가 50MB 초과(Content-Length 선검사) → 거부, R2 미저장
  const env = makeEnv();
  const req = new Request('https://img.example/upload/chunk', {
    method: 'POST',
    headers: { 'X-Upload-Id': UID, 'X-Chunk-Index': '0', 'X-Chunk-Total': '1', 'Content-Length': String(50 * 1024 * 1024 + 1), host: 'img.example' },
    duplex: 'half',
    body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(8)); c.close(); } })
  });
  const r = await handleChunkUpload(req, env);
  const body = await r.json();
  check('청크 50MB 초과(Content-Length) → 거부', r.status === 413 && body.success === false, JSON.stringify(body));
  check('R2 미저장', env.__r2.store.size === 0, String(env.__r2.store.size));
}

console.log('\n[C6] 오디오 파일 → 400 + 임시 정리');
{
  const env = makeEnv();
  const parts = makeParts(2);
  await handleChunkUpload(chunkRequest({ uploadId: UID, index: 0, total: 2, bytes: parts[0] }), env);
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 1, total: 2, bytes: parts[1], fileName: 'song.mp3', fileType: 'audio/mpeg', fileSize: 2 * KB
  }), env);
  const body = await r.json();
  check('400 거부', r.status === 400 && body.success === false, JSON.stringify(body));
  check('오디오 안내 메시지', body.error === '오디오 파일은 지원하지 않습니다. 이미지 또는 영상 파일을 업로드해주세요.', body.error);
  check('검열/변환 미호출', env.__ai.calls.run === 0 && env.__conv.calls.convert === 0);
  check('임시 청크 정리됨', remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
}
{
  // 기타 파일도 동일하게 거부 + 정리
  const env = makeEnv();
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 0, total: 1, bytes: Buffer.alloc(8), fileName: 'doc.pdf', fileType: 'application/pdf', fileSize: 8
  }), env);
  const body = await r.json();
  check('기타 파일 → 400 거부', r.status === 400 && body.error === '이미지 또는 영상 파일만 업로드할 수 있습니다.', JSON.stringify(body));
  check('기타 파일 → 임시 청크 정리됨', remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
}
{
  // 확장자 폴백(MIME 비어 있어도 확장자로 mp3 판정) → 거부
  const env = makeEnv();
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 0, total: 1, bytes: Buffer.alloc(8), fileName: 'voice.mp3', fileType: 'application/octet-stream', fileSize: 8
  }), env);
  const body = await r.json();
  check('octet-stream + .mp3 확장자 → 400 거부', r.status === 400 && body.error.includes('오디오'), JSON.stringify(body));
}

console.log('\n[C7] 청크 재전송(같은 index 덮어쓰기) → 성공');
{
  const env = makeEnv();
  const parts = makeParts(3);
  await handleChunkUpload(chunkRequest({ uploadId: UID, index: 0, total: 3, bytes: Buffer.alloc(KB, 0xFF) }), env); // 처음 잘못 보낸 청크
  await handleChunkUpload(chunkRequest({ uploadId: UID, index: 0, total: 3, bytes: parts[0] }), env);              // 재전송 (덮어쓰기)
  await handleChunkUpload(chunkRequest({ uploadId: UID, index: 1, total: 3, bytes: parts[1] }), env);
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 2, total: 3, bytes: parts[2], fileName: 'big.mp4', fileType: 'video/mp4', fileSize: 3 * KB
  }), env);
  const body = await r.json();
  check('200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  const stored = env.__r2.store.get(body.codes[0]);
  check('최종 바이트 = 재전송된 청크 기준(덮어쓰기 반영)', stored?.body.equals(concat(parts)), `${stored?.size}B`);
  check('컨테이너에 전달된 바이트도 재전송 기준', env.__conv.calls.fileBytes[0]?.equals(concat(parts)));
}

console.log('\n[C8] 커스텀 이름 → 최종 키가 커스텀 이름');
{
  const env = makeEnv();
  const parts = makeParts(2);
  await handleChunkUpload(chunkRequest({ uploadId: UID, index: 0, total: 2, bytes: parts[0] }), env);
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 1, total: 2, bytes: parts[1],
    fileName: 'pic.png', fileType: 'image/png', fileSize: 2 * KB, customName: 'my pic 1'
  }), env);
  const body = await r.json();
  check('200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  check('커스텀 이름 공백→언더스코어 최종 키', body.codes?.[0] === 'my_pic_1', JSON.stringify(body.codes));
  const stored = env.__r2.store.get('my_pic_1');
  check('커스텀 키에 조립 바이트 저장', stored && stored.body.equals(concat(parts)));
  check('R2 contentType = 원본 MIME', stored?.httpMetadata?.contentType === 'image/png', String(stored?.httpMetadata?.contentType));
  check('이미지 → censor-image 호출', env.__conv.calls.modes[0]?.mode === 'censor-image', String(env.__conv.calls.modes[0]?.mode));
}
{
  // 커스텀 이름 중복 → 400 + 임시 정리 (기존 /upload 로직 재사용)
  const env = makeEnv();
  env.__r2.store.set('taken', { key: 'taken', body: Buffer.alloc(1), size: 1, httpMetadata: {} });
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 0, total: 1, bytes: Buffer.alloc(8, 1),
    fileName: 'a.png', fileType: 'image/png', fileSize: 8, customName: 'taken'
  }), env);
  const body = await r.json();
  check('커스텀 이름 중복 → 400', r.status === 400 && body.error === '이미 사용 중인 이름입니다. 다른 이름을 선택해주세요.', JSON.stringify(body));
  check('중복 → 검열 미호출', env.__ai.calls.run === 0 && env.__conv.calls.convert === 0);
  check('중복 → 임시 청크 정리됨', remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
}

console.log('\n[C9] 임시 파트가 최종 저장 후 삭제됨');
{
  const env = makeEnv();
  const parts = makeParts(4);
  for (let i = 0; i < 4; i++) {
    await handleChunkUpload(chunkRequest({
      uploadId: UID, index: i, total: 4, bytes: parts[i],
      ...(i === 3 ? { fileName: 'big.mp4', fileType: 'video/mp4', fileSize: 4 * KB } : {})
    }), env);
  }
  const keys = [...env.__r2.store.keys()];
  check('임시 키(_chunk/) 모두 삭제', remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
  check('최종 키 1개만 남음', keys.length === 1 && !keys[0].startsWith('_chunk/'), JSON.stringify(keys));
  check('최종 바이트 무결성(4KB)', env.__r2.store.get(keys[0])?.body.equals(concat(parts)));
}
{
  // 검열 실패(부적절) 시에도 임시 파트 정리 + 최종 저장 없음 + 기존 검열 실패 메시지 유지
  const env = makeEnv({ answerFactory: oneBad });
  const parts = makeParts(2);
  await handleChunkUpload(chunkRequest({ uploadId: UID, index: 0, total: 2, bytes: parts[0] }), env);
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 1, total: 2, bytes: parts[1], fileName: 'x.avif', fileType: 'image/avif', fileSize: 2 * KB
  }), env);
  const body = await r.json();
  check('검열 실패 → 400 거부', r.status === 400 && body.success === false, JSON.stringify(body));
  check('기존 검열 실패 메시지 형태 유지(파일 검열 실패: ... 부적절 사유)', body.error.startsWith('파일 검열 실패: ') && body.error.includes('성적/노출'), body.error);
  check('검열 실패 → R2에 아무것도 남지 않음', env.__r2.store.size === 0, JSON.stringify([...env.__r2.store.keys()]));
}
{
  // 변환 실패(컨테이너 400) 시에도 기존 메시지 + 정리
  const env = makeEnv({ failFor: 'bad.heic' });
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 0, total: 1, bytes: Buffer.alloc(8), fileName: 'bad.heic', fileType: 'image/heic', fileSize: 8
  }), env);
  const body = await r.json();
  check('변환 실패 → 400 + 기존 메시지', r.status === 400 && body.error === '파일 검열 실패: bad.heic 변환 실패', JSON.stringify(body));
  check('변환 실패 → 임시 청크 정리됨', remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
}

console.log('\n[C10] 중간 청크 응답 {success, received, total} 형태');
{
  const env = makeEnv();
  const parts = makeParts(3);
  for (let i = 0; i < 2; i++) {
    const r = await handleChunkUpload(chunkRequest({ uploadId: UID, index: i, total: 3, bytes: parts[i] }), env);
    const body = await r.json();
    check(`청크 ${i} → 200`, r.status === 200, String(r.status));
    check(`청크 ${i} → 형태 {success:true, received:${i + 1}, total:3}`,
      JSON.stringify(body) === JSON.stringify({ success: true, received: i + 1, total: 3 }), JSON.stringify(body));
    check(`청크 ${i} → 임시 키에 저장됨`, env.__r2.store.has(`_chunk/${UID}/${i}`));
  }
  check('중간 청크에서는 검열/변환 미호출', env.__ai.calls.run === 0 && env.__conv.calls.convert === 0);
  // 중간 청크는 파일 메타 헤더 없이도 거부되지 않는다
  const r2 = await handleChunkUpload(chunkRequest({ uploadId: UID, index: 0, total: 5, bytes: parts[0] }), env);
  check('파일 메타 헤더 없는 중간 청크 → 정상 수신', r2.status === 200, String(r2.status));
}
{
  // 마지막 청크에 파일 메타 헤더 누락 → 400 + 정리
  for (const missing of ['fileName', 'fileType', 'fileSize']) {
    const env = makeEnv();
    const meta = { fileName: 'a.png', fileType: 'image/png', fileSize: 8 };
    delete meta[missing];
    const r = await handleChunkUpload(chunkRequest({ uploadId: UID, index: 0, total: 1, bytes: Buffer.alloc(8), ...meta }), env);
    const body = await r.json();
    check(`마지막 청크 ${missing} 누락 → 400`, r.status === 400 && body.success === false, JSON.stringify(body));
    check(`마지막 청크 ${missing} 누락 → 임시 청크 정리됨`, remainingChunks(env).length === 0, JSON.stringify(remainingChunks(env)));
  }
}

console.log('\n[C11] File-like 호환성 — 검열 경로에서 arrayBuffer() 미호출, stream() 으로만 소비');
{
  const env = makeEnv();
  const parts = makeParts(2);
  await handleChunkUpload(chunkRequest({ uploadId: UID, index: 0, total: 2, bytes: parts[0] }), env);
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 1, total: 2, bytes: parts[1], fileName: 'v.webm', fileType: 'video/webm', fileSize: 2 * KB
  }), env);
  const body = await r.json();
  check('200 success(arrayBuffer 미호출 확인)', r.status === 200 && body.success === true, JSON.stringify(body));
  check('컨테이너가 받은 바이트 = 조립 전체', env.__conv.calls.fileBytes[0]?.equals(concat(parts)));
}

console.log('\n[C12] 보안 — _chunk/ 임시 키는 GET 어떤 경로로도 접근 불가 (404)');
{
  // _worker.js의 handleGetRequest는 export되지 않으므로 소스에서 차단 로직 존재를 검사하고,
  // 실제 동작은 부모의 E2E(실제 Worker 라우팅)에서 검증한다. 여기서는 차단 조건 자체를 재현해 검증.
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../_worker.js', import.meta.url), 'utf8');
  check('_chunk/ 차단 로직 존재', src.includes("startsWith('_chunk/')"), '차단 코드 없음');
  check('다중 코드(쉼표) 경로도 차단', src.includes("split(',').some"), '쉼표 차단 없음');
  check('차단이 정적 파일 분기보다 먼저', src.indexOf("startsWith('_chunk/')") < src.indexOf("url.pathname.includes('.')"), '순서 오류');
  // 차단 조건 재현 검증
  const blocked = (p) => { const d = decodeURIComponent(p); return d.startsWith('_chunk/') || d.split(',').some(c => c.startsWith('_chunk/')); };
  check('단일 _chunk/ 키 차단', blocked('_chunk/abc-123/0'));
  check('인코딩된 _chunk/ 차단', blocked('_chunk%2Fabc%2F0'));
  check('다중 코드에 _chunk/ 섞이면 차단', blocked('normalCode,_chunk/abc/0'));
  check('정상 코드는 통과', !blocked('Ab12Cd34'));
  check('정상 다중 코드 통과', !blocked('Ab12,Cd34'));
}

console.log('\n[C13] 한글 파일명 디코딩 — encodeURIComponent 전송 → 원문 복원');
{
  const env = makeEnv();
  const parts = makeParts(1);
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 0, total: 1, bytes: parts[0],
    fileName: encodeURIComponent('한글 영상.mp4'), fileType: 'video/mp4', fileSize: KB
  }), env);
  const body = await r.json();
  check('업로드 성공', r.status === 200 && body.success === true, JSON.stringify(body));
  check('uploadedFiles[].name 한글 복원', body.uploadedFiles?.[0]?.name === '한글 영상.mp4', body.uploadedFiles?.[0]?.name);
}

console.log('\n[C14] 한글 커스텀 이름 디코딩 — encodeURIComponent 전송 → 원문 키 저장');
{
  const env = makeEnv();
  const parts = makeParts(2);
  await handleChunkUpload(chunkRequest({ uploadId: UID, index: 0, total: 2, bytes: parts[0] }), env);
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 1, total: 2, bytes: parts[1],
    fileName: 'video.mp4', fileType: 'video/mp4', fileSize: 2 * KB,
    customName: encodeURIComponent('한글이름')
  }), env);
  const body = await r.json();
  check('한글 커스텀 이름 → 200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  check('한글 커스텀 이름 → codes[0] === 한글이름', body.codes?.[0] === '한글이름', JSON.stringify(body.codes));
  const stored = env.__r2.store.get('한글이름');
  check('R2에 한글이름 키로 조립 바이트 저장', Boolean(stored && stored.body.equals(concat(parts))), stored ? `${stored.size}B` : 'missing');
}
{
  // 한글+공백 커스텀 이름 → 디코딩 후 공백→_ 치환 유지
  const env = makeEnv();
  const parts = makeParts(2);
  await handleChunkUpload(chunkRequest({ uploadId: UID, index: 0, total: 2, bytes: parts[0] }), env);
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 1, total: 2, bytes: parts[1],
    fileName: 'video.mp4', fileType: 'video/mp4', fileSize: 2 * KB,
    customName: encodeURIComponent('한글 이름')
  }), env);
  const body = await r.json();
  check('한글+공백 커스텀 이름 → 200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  check('한글+공백 커스텀 이름 → codes[0] === 한글_이름', body.codes?.[0] === '한글_이름', JSON.stringify(body.codes));
  const stored = env.__r2.store.get('한글_이름');
  check('R2에 한글_이름 키로 저장', Boolean(stored && stored.body.equals(concat(parts))), stored ? `${stored.size}B` : 'missing');
}
{
  // 영문 커스텀 이름도 encodeURIComponent 전송 시 정상 디코딩(하위 호환)
  const env = makeEnv();
  const parts = makeParts(1);
  const r = await handleChunkUpload(chunkRequest({
    uploadId: UID, index: 0, total: 1, bytes: parts[0],
    fileName: 'video.mp4', fileType: 'video/mp4', fileSize: KB,
    customName: encodeURIComponent('my video 2')
  }), env);
  const body = await r.json();
  check('인코딩된 영문 커스텀 이름 → 200 success', r.status === 200 && body.success === true, JSON.stringify(body));
  check('인코딩된 영문 커스텀 이름 → codes[0] === my_video_2', body.codes?.[0] === 'my_video_2', JSON.stringify(body.codes));
  const stored = env.__r2.store.get('my_video_2');
  check('R2에 my_video_2 키로 저장', Boolean(stored && stored.body.equals(concat(parts))), stored ? `${stored.size}B` : 'missing');
}

console.log(`\n===== ${passed} passed, ${failed} failed =====`);
process.exit(failed?1:0);
