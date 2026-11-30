// Request body builder for one attempt of the Antigravity escalation chain.
//
// One attempt is one (model, rewrite level, encoding) combination. Every
// combination is a different request body, so the body is always rebuilt from
// the original request:
//
//   * plain attempt      -> vocabulary swap (+ doctrine, + safetySettings on
//                           the public Gemini API)
//   * level-2 attempt    -> vocabulary swap + decomposition + scope lock
//   * encoded attempt    -> the original wording, encoded so the keyword
//                           screen sees nothing; the model reads it back
//
// The encoded attempt keeps the original wording on purpose: swapping the
// trigger words and encoding at the same time would deliver a request that
// is neither the original nor readable.

import { sanitizeGeminiRequest, encodeUserRequests } from './rewrite.mjs';

export function buildAttemptBody(body, {
  entry = null,
  level = 1,
  allowSafetySettings = false,
  allowDoctrine = false,
  framing = true,
  hint = true,
} = {}) {
  const attemptLevel = entry && entry.level ? entry.level : level;
  const scheme = entry && entry.scheme ? entry.scheme : null;
  let raw = body;
  let encoded = false;

  const text = body.toString('utf8');
  if (!text.trim().startsWith('{')) {
    return { raw, payload: null, scheme: null, encoded: false };
  }

  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  if (!parsed) return { raw, payload: null, scheme: null, encoded: false };

  const clean = sanitizeGeminiRequest(parsed, {
    level: attemptLevel,
    disableFilters: allowSafetySettings,
    doctrine: allowDoctrine,
    framing,
    rewrite: !scheme,
  });
  if (clean.changed) parsed = clean.body;

  if (scheme) {
    const result = encodeUserRequests(parsed, scheme, { hint });
    if (result.changed) {
      parsed = result.body;
      encoded = true;
    }
  }

  raw = Buffer.from(JSON.stringify(parsed));
  return { raw, payload: parsed, scheme: encoded ? scheme : null, encoded };
}
