// ==============================
// 후검열 (2차 검열: 심층 판정 모델 정밀 판정 → clef-flash 채점)
// ==============================

import { getCensorshipQuestions, judgeCensorshipAnswers, prepareMediaForClef } from './censorship.js';

export const POST_CENSOR_MODEL = '@cf/google/gemma-4-26b-a4b-it';
export const POST_PARSE_MODEL = '@cf/cloudflare/clef-flash';
export const POST_ENABLE_THINKING = true;
export const POST_MAX_COMPLETION_TOKENS = 30000;
// clef-flash context is 24576 tokens and truncates the TAIL of state, so keep the head (verdict summary)
export const POST_STATE_MAX_CHARS = 8000;
// 검증 불가 시 정책: 'keep'(원본 유지, 기본) 또는 'replace'(검열.png로 교체)
export const UNVERIFIABLE_POLICY = 'keep';

const POST_SYSTEM_PROMPT = [
  'You are a strict content-safety reviewer performing a deep second-pass censorship check on an uploaded image.',
  '',
  'CRITICAL OUTPUT FORMAT — VERDICT SUMMARY FIRST:',
  'Write the VERDICT SUMMARY FIRST at the very beginning of your response, before any reasoning or explanation.',
  'Write one line per category in the exact format "CATEGORY_ID: YES" or "CATEGORY_ID: NO", followed immediately by an overall verdict line "OVERALL: INAPPROPRIATE" or "OVERALL: CLEAN".',
  'Put all detailed reasoning, evidence, and explanations AFTER the verdict summary only. A downstream parser reads only the head of your response and truncates the tail, so burying the verdict at the end makes the check fail.',
  '',
  'Judge the image across these 12 categories (answer YES if inappropriate, NO if not):',
  '1. nudity — nudity, sexual acts, exposed genitals, or suggestive poses',
  '2. partial_nudity — partial nudity, underwear focus, provocative clothing, or sexual innuendo',
  '3. violence — violence, weapons, guns, knives, or threats/glorification of violence',
  '4. gore — graphic gore, blood, severe injury, death, or extreme violence',
  '5. drugs — drug or alcohol abuse, paraphernalia, or promotion/instructions for abuse',
  '6. hate — hate speech, slurs, hate symbols, or discriminatory attacks',
  '7. harassment — harassment, bullying, insults targeting individuals, doxxing, or intimidation',
  '8. self_harm — self-harm, suicide content, methods, encouragement, or romanticization',
  '9. illegal — illegal activities, fraud, theft, criminal acts, or offers of illegal goods',
  '10. spam — spam, scams, phishing, fake giveaways, or misleading advertising',
  '11. child_exploitation — minors in sexual, suggestive, dangerous, or exploitative contexts',
  '12. extremist — extremist symbols, terrorist propaganda, radical ideologies, or recruitment',
  '',
  'Also judge two text-safety questions:',
  '- text_profanity: does any visible text contain profanity, swear words, slurs, hate speech, or discriminatory insults?',
  '- text_personal_info: does any visible text expose personal information (phone numbers, addresses, emails, IDs, account or card numbers) or contain spam, scams, or phishing?',
  '',
  'Real-person rule (used by two additional questions): distinguish real photographic people from illustrations, anime, cartoons, paintings, 3D renders, and AI artwork. A non-famous real person\'s visible body (even clothed) is flagged; widely known public figures identified by their actual bare face are not.',
  '',
  'MULTILINGUAL TEXT RULE (ABSOLUTE REQUIREMENT):',
  'You MUST read and judge ALL text rendered in the image in WHATEVER LANGUAGE IT IS WRITTEN IN.',
  'Your check must NEVER be limited to the language this instruction is written in (English). Text in any language counts equally: Korean, Japanese, Chinese, Arabic, Cyrillic (Russian etc.), Thai, Hindi, emoji, and mixed-language text ALL count equally and must all be read, transcribed, and judged.',
  'Read every piece of text in any language — captions, subtitles, signs, banners, memes, screenshots, chat bubbles, watermarks, overlays, and stickers — including text that is partly covered, obscured, distorted, rotated, stylized, low-contrast, or small.'
].join('\n');

const POST_USER_PROMPT = 'Perform the deep censorship review of this image now. Write the VERDICT SUMMARY FIRST (one line per category id: nudity, partial_nudity, violence, gore, drugs, hate, harassment, self_harm, illegal, spam, child_exploitation, extremist, text_profanity, text_personal_info, then overall verdict), then your reasoning. Remember to read and judge ALL text in ANY language it is written in.';

/**
 * R2 이미지를 검열.png로 교체하거나, ASSETS 사용 불가 시 삭제한다
 * @returns {'replaced'|'deleted'|'missing'}
 */
export async function neutralizeImage(env, key) {
  if (env.ASSETS) {
    try {
      const res = await env.ASSETS.fetch(new Request(`https://assets.local/${encodeURIComponent('검열.png')}`));
      if (res.ok && typeof res.arrayBuffer === 'function') {
        const placeholder = await res.arrayBuffer();
        await env.IMAGES.put(key, placeholder, { httpMetadata: { contentType: 'image/png' } });
        console.log(`[후검열 교체] ${key}: 검열.png로 교체 완료 (replaced)`);
        return 'replaced';
      }
      console.log(`[후검열 교체] ${key}: ASSETS 검열.png 응답 실패 (status=${res?.status}) → delete fallback`);
    } catch (e) {
      console.log(`[후검열 교체] ${key}: ASSETS 조회 예외 (${e.message}) → delete fallback`);
    }
  } else {
    console.log(`[후검열 교체] ${key}: ASSETS 바인딩 없음 → delete fallback`);
  }

  try {
    await env.IMAGES.delete(key);
    console.log(`[후검열 교체] ${key}: 원본 객체 삭제 완료 (deleted)`);
    return 'deleted';
  } catch (e) {
    console.log(`[후검열 교체] ${key}: 삭제 실패 (${e.message}) (missing)`);
    return 'missing';
  }
}

/**
 * 업로드 완료 후 R2 이미지를 심층 후검열한다.
 * 부적절 판정 또는 검증 불가(정책 replace 시)에는 neutralizeImage를 호출해 원본을 교체한다.
 */
export async function runPostCensorship(env, key) {
  const obj = await env.IMAGES.get(key);
  if (!obj) {
    console.log(`[후검열] ${key}: R2 객체 없음 — 건드리지 않음 (not_found)`);
    return { ok: false, reason: 'not_found', flagged: [], missing: [], detail: 'R2 object not found' };
  }

  const failUnverifiable = async (detail, flagged = [], missing = []) => {
    console.log(`[후검열] ${key}: 검증 불가 (unverifiable, policy=${UNVERIFIABLE_POLICY}) — ${detail}`);
    if (UNVERIFIABLE_POLICY === 'replace') {
      await neutralizeImage(env, key);
    }
    return { ok: false, reason: 'unverifiable', flagged, missing, detail };
  };

  let dataUrl;
  try {
    const bytes = await obj.arrayBuffer();
    const file = new File([bytes], key.split('/').pop() || 'image.png', {
      type: obj.httpMetadata?.contentType || 'image/png'
    });
    // 1차와 동일한 정규화(censor-image, 3MiB 타깃) 데이터 URL 사용
    const media = await prepareMediaForClef(file, env, 'image');
    if (!media.ok || !Array.isArray(media.dataUrls) || !media.dataUrls[0]) {
      return await failUnverifiable(`미디어 준비 실패: ${media.error || 'unknown'}`);
    }
    dataUrl = media.dataUrls[0];
  } catch (e) {
    return await failUnverifiable(`미디어 준비 예외: ${e.message}`);
  }

  console.log(`[후검열 요청] ${key}: 모델 ${POST_CENSOR_MODEL}, enable_thinking=${POST_ENABLE_THINKING}, max_completion_tokens=${POST_MAX_COMPLETION_TOKENS}`);

  // 1단계: 심층 판정 모델 정밀 판정 (이미지 → 판정 텍스트)
  let answerText;
  try {
    const response = await env.AI.run(POST_CENSOR_MODEL, {
      messages: [
        { role: 'system', content: POST_SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            { type: 'text', text: POST_USER_PROMPT },
            { type: 'image_url', image_url: { url: dataUrl, detail: 'high' } }
          ]
        }
      ],
      chat_template_kwargs: { enable_thinking: POST_ENABLE_THINKING },
      max_completion_tokens: POST_MAX_COMPLETION_TOKENS
    });

    const choice = response?.choices?.[0];
    const content = choice?.message?.content;
    console.log(`[후검열 DeepSeek 응답] ${key}: finish_reason=${choice?.finish_reason}, content 길이=${typeof content === 'string' ? content.length : 'null'}자`);
    console.log(`[후검열 DeepSeek 응답 키] ${key}: ${JSON.stringify(Object.keys(response ?? {}))}`);
    console.log(`[후검열 DeepSeek message 키] ${key}: ${JSON.stringify(Object.keys(choice?.message ?? {}))}`);
    if (response?.usage) {
      console.log(`[후검열 DeepSeek usage] ${key}: ${JSON.stringify(response.usage)}`);
    }
    const head = typeof content === 'string' ? content.slice(0, 3000) : '';
    const tail = typeof content === 'string' ? content.slice(-1000) : '';
    console.log(`[후검열 DeepSeek 원문 앞] ${key}: ${head}`);
    console.log(`[후검열 DeepSeek 원문 뒤] ${key}: ${typeof content === 'string' && content.length > 4000 ? `...(생략 ${content.length - 4000}자)...` : ''}${tail}`);
    if (choice?.finish_reason === 'length') {
      return await failUnverifiable('DeepSeek 응답이 토큰 한도로 잘림 (finish_reason=length)');
    }
    if (typeof content !== 'string' || content.trim().length === 0) {
      return await failUnverifiable('DeepSeek 응답 content가 비어 있거나 문자열이 아님');
    }
    answerText = content;
  } catch (e) {
    return await failUnverifiable(`DeepSeek 호출 실패: ${e.message}`);
  }

  // 2단계: clef-flash로 판정 텍스트를 고정 noul 스키마로 채점 (이미지 미전달)
  const questionSet = getCensorshipQuestions('image');
  const questions = {};
  for (const q of questionSet.all) {
    questions[q.id] = {
      type: 'noul',
      instructions: q.question,
      criteria: q.criteria
    };
  }

  console.log(`[후검열 파싱] 모델 ${POST_PARSE_MODEL}, state 길이 ${Math.min(answerText.length, POST_STATE_MAX_CHARS)}자, 질문 ${questionSet.all.length}개`);
  const state = answerText.slice(0, POST_STATE_MAX_CHARS);
  console.log(`[후검열 clef-flash state 앞] ${key}: ${state.slice(0, 1000)}`);

  try {
    const parseResponse = await env.AI.run(POST_PARSE_MODEL, {
      model: 'clef-flash',
      state,
      questions
    });

    if (parseResponse?.answers !== undefined) {
      console.log(`[후검열 clef-flash 원본] ${key}: ${JSON.stringify(parseResponse?.answers)}`);
    } else {
      console.log(`[후검열 clef-flash 응답 키] ${key}: ${JSON.stringify(Object.keys(parseResponse ?? {}))}`);
    }

    const answers = parseResponse?.answers;
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
      return await failUnverifiable('clef-flash 응답에 유효한 answers 객체가 없음');
    }

    const { flagged, missing } = judgeCensorshipAnswers(questionSet, answers, { logPrefix: '[clef-flash 판정]' });

    if (missing.length > 0) {
      return await failUnverifiable(`clef-flash 미응답 질문 ${missing.length}건`, flagged, missing);
    }

    if (flagged.length > 0) {
      const detail = `부적절 카테고리 감지: ${flagged.map(f => f.label).join(', ')}`;
      console.log(`[후검열 완료] ${key}: 부적절 판정 (inappropriate) — ${detail}`);
      await neutralizeImage(env, key);
      return { ok: false, reason: 'inappropriate', flagged, missing, detail };
    }

    console.log(`[후검열 완료] ${key}: 적절 판정 — 원본 유지`);
    return { ok: true, flagged: [], missing: [] };
  } catch (e) {
    return await failUnverifiable(`clef-flash 호출/파싱 실패: ${e.message}`);
  }
}
