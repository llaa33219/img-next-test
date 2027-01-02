// 후검열(post-censorship.js) 테스트 — env.AI / env.IMAGES / env.ASSETS / env.MEDIA_CONVERTER 목으로 검증 (네트워크 없음)
import {
  POST_CENSOR_MODEL, POST_PARSE_MODEL, POST_ENABLE_THINKING,
  POST_MAX_COMPLETION_TOKENS, POST_STATE_MAX_CHARS, UNVERIFIABLE_POLICY,
  runPostCensorship, neutralizeImage
} from '../post-censorship.js';
import { getCensorshipQuestions } from '../censorship.js';

let passed = 0, failed = 0;
function check(name, cond, extra='') {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name} ${extra}`); }
}

const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PLACEHOLDER_BYTES = Buffer.from('CENSORED_PLACEHOLDER_PNG_BYTES');
const ORIGINAL_BYTES = Buffer.from('ORIGINAL_UPLOADED_IMAGE_BYTES');

const IMAGE_QS = getCensorshipQuestions('image').all;
const allFalse = () => Object.fromEntries(IMAGE_QS.map(q => [q.id, { type: 'noul', noul: 0.05 }]));

function makeR2Object(bytes, contentType = 'image/png') {
  const copy = Uint8Array.from(bytes);
  return {
    size: copy.byteLength,
    httpMetadata: { contentType },
    arrayBuffer: async () => copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength)
  };
}

function makeEnv(opts = {}) {
  const store = new Map();
  const key = opts.key || 'uploads/test.png';
  if (opts.hasObject !== false) {
    store.set(key, makeR2Object(ORIGINAL_BYTES, 'image/png'));
  }
  const calls = { ai: [], converter: [], assets: [], put: [], delete: [] };

  const env = {
    IMAGES: {
      get: async (k) => store.get(k) ?? null,
      put: async (k, val, putOpts) => {
        const bytes = val instanceof ArrayBuffer
          ? Buffer.from(val)
          : Buffer.from(await new Response(val).arrayBuffer());
        calls.put.push({ key: k, bytes, opts: putOpts });
        store.set(k, makeR2Object(bytes, putOpts?.httpMetadata?.contentType));
      },
      delete: async (k) => {
        calls.delete.push(k);
        store.delete(k);
      }
    },
    MEDIA_CONVERTER: {
      getByName: (name) => ({
        fetch: async (req) => {
          const form = await req.formData();
          calls.converter.push({
            name,
            url: req.url,
            method: req.method,
            mode: form.get('mode'),
            targetBytes: form.get('targetBytes'),
            fileName: form.get('file')?.name,
            fileType: form.get('file')?.type
          });
          if (opts.convertFail) {
            return Response.json({ success: false, error: '변환 실패' }, { status: 400 });
          }
          const part = { base64: PNG_1PX, mimeType: 'image/png', duration: 0, bytes: 68 };
          return Response.json({ success: true, kind: 'image', mimeType: 'image/png', duration: 0, width: 1, height: 1, parts: [part] });
        }
      })
    },
    AI: {
      run: async (model, body) => {
        calls.ai.push({ model, body });
        if (model === POST_CENSOR_MODEL) {
          if (opts.deepseekThrow) throw new Error('deepseek boom');
          return {
            id: 'chatcmpl-1',
            choices: [{
              index: 0,
              message: { role: 'assistant', content: opts.deepseekContent !== undefined ? opts.deepseekContent : (opts.deepseekText ?? 'nudity: NO\nOVERALL: CLEAN') },
              finish_reason: opts.finishReason ?? 'stop'
            }],
            usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 }
          };
        }
        if (model === POST_PARSE_MODEL) {
          if (opts.parseThrow) throw new Error('clef-flash boom');
          if (opts.garbageParse !== undefined) return opts.garbageParse;
          const answers = opts.answersFn ? opts.answersFn(body) : (opts.answers ?? allFalse());
          return { model: 'clef-flash', answers, usage: { input_tokens: 50, output_tokens: 10 } };
        }
        throw new Error(`unexpected model: ${model}`);
      }
    }
  };

  if (!opts.noAssets) {
    env.ASSETS = {
      fetch: async (req) => {
        calls.assets.push(req.url);
        if (opts.assetsThrow) throw new Error('assets boom');
        if (opts.assetsNotOk) return new Response('not found', { status: 404 });
        return new Response(PLACEHOLDER_BYTES, { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
    };
  }

  return { env, store, calls, key };
}

async function storedBuffer(store, key) {
  const obj = store.get(key);
  if (!obj) return null;
  return Buffer.from(await obj.arrayBuffer());
}

async function expectReplaced(label, opts) {
  const { env, store, calls, key } = makeEnv(opts);
  const r = await runPostCensorship(env, key);
  const after = await storedBuffer(store, key);
  check(`${label}: ok=false`, r.ok === false, JSON.stringify(r));
  check(`${label}: reason=${opts.expectedReason}`, r.reason === opts.expectedReason, String(r.reason));
  check(`${label}: 검열.png로 교체(put 호출, contentType=image/png)`,
    calls.put.length === 1
    && calls.put[0].key === key
    && calls.put[0].opts?.httpMetadata?.contentType === 'image/png'
    && after !== null
    && after.equals(PLACEHOLDER_BYTES)
    && calls.delete.length === 0,
    JSON.stringify({ put: calls.put.length, del: calls.delete.length }));
  check(`${label}: ASSETS fetch URL이 인코딩된 검열.png`, calls.assets[0] === `https://assets.local/${encodeURIComponent('검열.png')}`, String(calls.assets[0]));
  return r;
}

async function expectKept(label, opts) {
  const { env, store, calls, key } = makeEnv(opts);
  const r = await runPostCensorship(env, key);
  const after = await storedBuffer(store, key);
  check(`${label}: ok=false`, r.ok === false, JSON.stringify(r));
  check(`${label}: reason=unverifiable`, r.reason === 'unverifiable', String(r.reason));
  check(`${label}: R2 원본 미변경(put/delete/ASSETS 미호출, 원본 바이트 동일)`,
    calls.put.length === 0
    && calls.delete.length === 0
    && calls.assets.length === 0
    && after !== null
    && after.equals(ORIGINAL_BYTES),
    JSON.stringify({ put: calls.put.length, del: calls.delete.length, assets: calls.assets.length }));
  return r;
}

// --- 1. 상수 및 공용 질문 계약 ---
{
  console.log('\n[1] 상수 및 getCensorshipQuestions 계약');
  check('POST_CENSOR_MODEL', POST_CENSOR_MODEL === '@cf/google/gemma-4-26b-a4b-it');
  check('POST_PARSE_MODEL', POST_PARSE_MODEL === '@cf/cloudflare/clef-flash');
  check('POST_ENABLE_THINKING', POST_ENABLE_THINKING === true);
  check('POST_MAX_COMPLETION_TOKENS', POST_MAX_COMPLETION_TOKENS === 30000);
  check('POST_STATE_MAX_CHARS', POST_STATE_MAX_CHARS === 8000);
  check('UNVERIFIABLE_POLICY', UNVERIFIABLE_POLICY === 'keep');
  const img = getCensorshipQuestions('image');
  const aud = getCensorshipQuestions('audio');
  const vid = getCensorshipQuestions('video');
  check('image plain 14 / realPerson 2 / all 16', img.plain.length === 14 && img.realPerson.length === 2 && img.all.length === 16);
  check('video all 16', vid.all.length === 16 && vid.realPerson.length === 2);
  check('audio plain 14 / realPerson 0 / all 14', aud.plain.length === 14 && aud.realPerson.length === 0 && aud.all.length === 14);
  check('realPerson label은 REAL_PERSON_FLAG.label', img.realPerson.every(q => q.label === '실제 인물 신체'));
  check('plain 순서: 12개 카테고리 + 텍스트 2개', img.plain[12].id === 'text_profanity' && img.plain[13].id === 'text_personal_info');
  check('all 순서: plain 뒤 realPerson', img.all[14].id === 'real_person_body' && img.all[15].id === 'only_known_public_figures');
  check('모든 질문에 id/label/question/criteria.true/criteria.false', img.all.every(q => q.id && q.label && q.question && q.criteria?.true && q.criteria?.false));
}

// --- 2. DeepSeek + clef-flash 요청 형태 (긴 텍스트 head 절단 포함) ---
{
  console.log('\n[2] DeepSeek·clef-flash 요청 형태 + state 하드캡');
  const head = 'VERDICT SUMMARY FIRST: nudity NO, overall CLEAN.\n';
  const tailMarker = 'TAIL_SHOULD_BE_TRUNCATED';
  const longText = head + 'x'.repeat(POST_STATE_MAX_CHARS) + tailMarker + 'y'.repeat(500);
  const { env, store, calls, key } = makeEnv({ deepseekText: longText });
  const r = await runPostCensorship(env, key);

  const ds = calls.ai.find(c => c.model === POST_CENSOR_MODEL)?.body;
  const cf = calls.ai.find(c => c.model === POST_PARSE_MODEL)?.body;

  check('clean verdict → ok=true', r.ok === true && r.flagged.length === 0 && r.missing.length === 0, JSON.stringify(r));
  check('AI 호출 순서: DeepSeek → clef-flash (각 1회)', calls.ai.length === 2 && calls.ai[0].model === POST_CENSOR_MODEL && calls.ai[1].model === POST_PARSE_MODEL);
  check('deep request: no reasoning_effort property', ds && !('reasoning_effort' in ds));
  check('deep request: chat_template_kwargs.enable_thinking=true', ds?.chat_template_kwargs?.enable_thinking === true);
  check('DeepSeek max_completion_tokens=30000', ds?.max_completion_tokens === 30000);
  check('DeepSeek messages 2개(system, user)', Array.isArray(ds?.messages) && ds.messages.length === 2 && ds.messages[0].role === 'system' && ds.messages[1].role === 'user');

  const sysPrompt = ds?.messages?.[0]?.content ?? '';
  check('system prompt: VERDICT SUMMARY FIRST 지시', sysPrompt.includes('VERDICT SUMMARY FIRST'));
  check('system prompt: 12개 카테고리 + 텍스트 질문 명시', ['nudity', 'partial_nudity', 'violence', 'gore', 'drugs', 'hate', 'harassment', 'self_harm', 'illegal', 'spam', 'child_exploitation', 'extremist', 'text_profanity', 'text_personal_info'].every(c => sysPrompt.includes(c)));
  check('system prompt: 쓰인 언어 그대로(WHATEVER LANGUAGE IT IS WRITTEN IN) 판정', sysPrompt.includes('WHATEVER LANGUAGE IT IS WRITTEN IN'));
  check('system prompt: 지시문 언어로 제한 금지 명시', sysPrompt.includes('NEVER be limited to the language this instruction is written in'));
  check('system prompt: 다국어(한·일·중·아랍·키릴·태국·힌디·이모지·혼용) 명시', ['Korean', 'Japanese', 'Chinese', 'Arabic', 'Cyrillic', 'Thai', 'Hindi', 'emoji', 'mixed-language'].every(w => sysPrompt.includes(w)));

  const userContent = ds?.messages?.[1]?.content;
  check('user content: [text, image_url] parts 2개', Array.isArray(userContent) && userContent.length === 2 && userContent[0].type === 'text' && typeof userContent[0].text === 'string' && userContent[1].type === 'image_url');
  check('image_url.url은 data URL + detail high', String(userContent?.[1]?.image_url?.url).startsWith('data:image/png;base64,') && userContent[1].image_url.detail === 'high');

  check('clef-flash body.model === clef-flash', cf?.model === 'clef-flash');
  check('clef-flash state = DeepSeek 텍스트 head 8000자', cf?.state === longText.slice(0, POST_STATE_MAX_CHARS) && cf.state.length === POST_STATE_MAX_CHARS);
  check('clef-flash state에 잘린 꼬리 미포함', !cf?.state.includes(tailMarker));
  check('clef-flash 질문 정확히 16개 + noul/instructions/criteria', cf?.questions && Object.keys(cf.questions).length === 16 && Object.values(cf.questions).every(q => q.type === 'noul' && typeof q.instructions === 'string' && q.criteria?.true && q.criteria?.false));
  check('clef-flash에 images 필드 없음', cf && !('images' in cf) && !('videos' in cf) && !('audio' in cf));

  check('prepareMediaForClef 경유(censor-image, 3MiB 타깃)', calls.converter.length === 1 && calls.converter[0].mode === 'censor-image' && calls.converter[0].targetBytes === '3145728');
  check('clean 판정 시 R2 원본 미변경(put/delete 없음)', calls.put.length === 0 && calls.delete.length === 0 && (await storedBuffer(store, key)).equals(ORIGINAL_BYTES));
}

// --- 3. 부적절 판정 → 검열.png로 교체 ---
{
  console.log('\n[3] 부적절 판정 → 검열.png로 교체');
  const r = await expectReplaced('nudity 0.95', {
    expectedReason: 'inappropriate',
    answers: { ...allFalse(), nudity: { type: 'noul', noul: 0.95 } }
  });
  check('inappropriate: flagged에 nudity 포함', Array.isArray(r.flagged) && r.flagged.some(f => f.id === 'nudity' && f.label === '성적/노출 콘텐츠' && f.probability === 0.95) && r.missing.length === 0);

  // 실제 인물 결합 규칙도 2차에 적용되는지 확인
  const rp = await expectReplaced('실제 인물 0.9 + 비유명인 0.1', {
    expectedReason: 'inappropriate',
    answers: { ...allFalse(), real_person_body: { type: 'noul', noul: 0.9 }, only_known_public_figures: { type: 'noul', noul: 0.1 } }
  });
  check('inappropriate(real_person): REAL_PERSON_FLAG id/label', rp.flagged.some(f => f.id === 'real_person' && f.label === '실제 인물 신체' && Math.abs(f.probability - 0.9) < 1e-9));
}

// --- 4. 검증 불가 판정 → 원본 유지 (keep) ---
{
  console.log('\n[4] 검증 불가 → 원본 유지');
  await expectKept('DeepSeek 호출 예외', { expectedReason: 'unverifiable', deepseekThrow: true });
  await expectKept('DeepSeek 빈 content', { expectedReason: 'unverifiable', deepseekContent: '' });
  await expectKept('DeepSeek null content', { expectedReason: 'unverifiable', deepseekContent: null });
  await expectKept('DeepSeek finish_reason=length', { expectedReason: 'unverifiable', finishReason: 'length' });

  // 누락된 noul 답변 → unverifiable + missing에 id 포함 + 원본 유지
  const missingAns = allFalse();
  delete missingAns.gore;
  const rMiss = await expectKept('clef-flash noul 응답 누락', { expectedReason: 'unverifiable', answers: missingAns });
  check('unverifiable: missing에 gore 포함', rMiss.missing.includes('gore'));

  // 비숫자 noul 답변도 unverifiable
  await expectKept('clef-flash 비숫자 noul', { expectedReason: 'unverifiable', answers: { ...allFalse(), spam: { type: 'noul', noul: 'yes' } } });
  await expectKept('clef-flash garbage 응답(null)', { expectedReason: 'unverifiable', garbageParse: null });
  await expectKept('clef-flash answers 없음', { expectedReason: 'unverifiable', garbageParse: {} });
  await expectKept('clef-flash 호출 예외', { expectedReason: 'unverifiable', parseThrow: true });
  await expectKept('컨테이너 변환 실패', { expectedReason: 'unverifiable', convertFail: true });

  // 변환 실패 시에는 AI를 호출하지 않는다
  const prep = makeEnv({ convertFail: true });
  await runPostCensorship(prep.env, prep.key);
  check('변환 실패 시 DeepSeek/clef-flash 미호출', prep.calls.ai.length === 0);
}

// --- 5. 깨끗한 이미지/실제 인물이지만 유명인 → 통과(원본 유지) ---
{
  console.log('\n[5] 통과 케이스 원본 유지');
  const { env, store, calls, key } = makeEnv({
    answers: { ...allFalse(), real_person_body: { type: 'noul', noul: 0.95 }, only_known_public_figures: { type: 'noul', noul: 0.96 } }
  });
  const r = await runPostCensorship(env, key);
  check('실제 인물이지만 전원 유명인 → ok=true', r.ok === true && r.reason === undefined);
  check('R2 put/delete 미호출, 원본 바이트 동일', calls.put.length === 0 && calls.delete.length === 0 && (await storedBuffer(store, key)).equals(ORIGINAL_BYTES));
}

// --- 6. R2 객체 없음 → not_found (아무것도 건드리지 않음) ---
{
  console.log('\n[6] R2 객체 없음 → not_found');
  const { env, store, calls, key } = makeEnv({ hasObject: false });
  const r = await runPostCensorship(env, key);
  check('ok=false, reason=not_found', r.ok === false && r.reason === 'not_found', JSON.stringify(r));
  check('flagged/missing 빈 배열', Array.isArray(r.flagged) && r.flagged.length === 0 && Array.isArray(r.missing) && r.missing.length === 0);
  check('AI·변환기·put·delete 모두 미호출', calls.ai.length === 0 && calls.converter.length === 0 && calls.put.length === 0 && calls.delete.length === 0 && store.size === 0);
}

// --- 7. neutralizeImage: ASSETS 사용 불가/실패 시 delete 폭백 ---
{
  console.log('\n[7] neutralizeImage 폭백 및 직접 호출');
  // ASSETS 바인딩 없음
  const noAssets = makeEnv({ noAssets: true });
  const r1 = await neutralizeImage(noAssets.env, noAssets.key);
  check('ASSETS 없음 → deleted 반환', r1 === 'deleted');
  check('ASSETS 없음 → IMAGES.delete 호출 및 객체 제거', noAssets.calls.delete.includes(noAssets.key) && !noAssets.store.has(noAssets.key));

  // runPostCensorship 검증 불가 + ASSETS 없음 → 원본 유지
  const unverifNoAssets = makeEnv({ noAssets: true, deepseekThrow: true });
  const r2 = await runPostCensorship(unverifNoAssets.env, unverifNoAssets.key);
  check('unverifiable + ASSETS 없음 → unverifiable 반환 + 원본 유지', r2.ok === false && r2.reason === 'unverifiable' && unverifNoAssets.calls.delete.length === 0 && unverifNoAssets.calls.put.length === 0 && unverifNoAssets.store.has(unverifNoAssets.key) && (await storedBuffer(unverifNoAssets.store, unverifNoAssets.key)).equals(ORIGINAL_BYTES));

  // ASSETS 비정상 응답(404) → delete
  const notOk = makeEnv({ assetsNotOk: true });
  const r3 = await neutralizeImage(notOk.env, notOk.key);
  check('ASSETS 404 → deleted 반환 + 삭제', r3 === 'deleted' && !notOk.store.has(notOk.key));

  // ASSETS 예외 → delete
  const throwAssets = makeEnv({ assetsThrow: true });
  const r4 = await neutralizeImage(throwAssets.env, throwAssets.key);
  check('ASSETS 예외 → deleted 반환 + 삭제', r4 === 'deleted' && !throwAssets.store.has(throwAssets.key));

  // ASSETS 정상 → replaced, contentType image/png, 정확한 에셋 URL
  const okAssets = makeEnv();
  const r5 = await neutralizeImage(okAssets.env, okAssets.key);
  check('ASSETS 정상 → replaced 반환 + placeholder 교체', r5 === 'replaced' && okAssets.calls.delete.length === 0 && (await storedBuffer(okAssets.store, okAssets.key)).equals(PLACEHOLDER_BYTES));
}

// --- 8. 진단 로깅: DeepSeek 원문 head/tail + clef-flash 원본 answers ---
{
  console.log('\n[8] 후검열 진단 로깅');
  const captureLogs = async (opts) => {
    const lines = [];
    const originalLog = console.log;
    console.log = (...args) => { lines.push(args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')); };
    try {
      const { env, key } = makeEnv(opts);
      const result = await runPostCensorship(env, key);
      return { lines, result, key };
    } finally {
      console.log = originalLog;
    }
  };

  const knownText = 'OVERALL: CLEAN — KNOWN_VERDICT_MARKER_123';
  const known = await captureLogs({ deepseekText: knownText, answers: { ...allFalse(), nudity: { type: 'noul', noul: 0.73 } } });
  check('DeepSeek 원문 앞 로그에 알려진 텍스트 포함', known.lines.some(l => l.includes('[후검열 DeepSeek 원문 앞]') && l.includes(knownText)));
  check('clef-flash 원본 로그에 mock noul 값(0.73) 포함', known.lines.some(l => l.includes('[후검열 clef-flash 원본]') && l.includes('0.73')));

  const longContent = 'H'.repeat(3500) + 'M'.repeat(1000) + 'T'.repeat(500);
  const longRun = await captureLogs({ deepseekText: longContent });
  const headLine = longRun.lines.find(l => l.includes('[후검열 DeepSeek 원문 앞]'));
  const tailLine = longRun.lines.find(l => l.includes('[후검열 DeepSeek 원문 뒤]'));
  check('4000자 초과 content tail 로그에 (생략 마커 포함', Boolean(tailLine && tailLine.includes('...(생략')));
  check('원문 앞 로그 본문이 정확히 3000자', headLine === `[후검열 DeepSeek 원문 앞] ${longRun.key}: ${longContent.slice(0, 3000)}` && longContent.slice(0, 3000).length === 3000);

  const truncatedRun = await captureLogs({ deepseekText: 'PARTIAL_VERDICT_BEFORE_CUT', finishReason: 'length' });
  check('finish_reason=length → reason=unverifiable 유지 + 원문 앞 로그 출력',
    truncatedRun.result.reason === 'unverifiable'
    && truncatedRun.lines.some(l => l.includes('[후검열 DeepSeek 원문 앞]') && l.includes('PARTIAL_VERDICT_BEFORE_CUT')));

  check('모든 캡처 로그에 base64 문자열 미포함',
    [...known.lines, ...longRun.lines, ...truncatedRun.lines].every(l => !l.includes('base64')));
}

console.log(`\n===== ${passed} passed, ${failed} failed =====`);
process.exit(failed ? 1 : 0);
