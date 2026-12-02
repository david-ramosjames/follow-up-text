// Reading a lead out of a Slack post, without needing a database or a model.
//
// Kept apart from the classifier on purpose. Everything here is deterministic
// and testable on its own, and the phone number in particular is never left to
// a model: being wrong about it means texting a stranger.
import { extractPhones, normalizePhone, parseCaseTypePhrases, spokenCaseType } from "./messaging.js";

// Slack apps put their content in wildly different places — some in `text`,
// some only inside block elements, some in legacy attachments. The four sources
// posting into the lead channel each pick a different one, so flatten all of it
// and let the reader see what a person sees.
export function flattenSlackMessage(event) {
  const parts = [];
  const seen = new Set();

  const walk = (node) => {
    if (node === null || node === undefined) return;
    if (typeof node === "string") { parts.push(node); return; }
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node !== "object") return;
    // Guards against a payload that refers back to itself.
    if (seen.has(node)) return;
    seen.add(node);

    for (const key of ["text", "value", "title", "pretext", "fallback", "alt_text"]) {
      const child = node[key];
      if (typeof child === "string") parts.push(child);
      else if (child && typeof child === "object") walk(child);
    }
    for (const key of ["blocks", "elements", "fields", "attachments"]) walk(node[key]);
  };

  walk(event?.text);
  walk(event?.blocks);
  walk(event?.attachments);

  // Slack markup carries no meaning for a reader and a lot of noise. Unwrap the
  // links rather than dropping them: a UTM or a form URL is often the only clue
  // to which source a post came from.
  return [...new Set(parts)]
    .join("\n")
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<tel:[^|>]*\|([^>]+)>/g, "$1")
    .replace(/<mailto:([^|>]+)(\|[^>]*)?>/g, "$1")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// conversations.history omits `channel` on each message. The event handler keys
// off event.channel, so a history row has to be given one before it is treated
// as a post.
export function historyMessageToEvent(channel, message) {
  return { ...message, channel, type: message?.type || "message" };
}

const SLACK_HISTORY_ERRORS = {
  not_in_channel:
    "The bot is not in this channel. Open it in Slack and /invite the follow-up bot.",
  channel_not_found:
    "Slack does not recognise that channel ID. Check it under Settings. If the channel is private, re-apply the app manifest and reinstall so the bot has groups:history.",
  missing_scope:
    "The Slack bot is missing permission to read this channel. Re-apply the app manifest, then reinstall the app to the workspace.",
  invalid_auth: "SLACK_BOT_TOKEN was rejected by Slack.",
  token_revoked: "SLACK_BOT_TOKEN was revoked. Install the Slack app again and put the new token in Railway.",
  account_inactive: "The Slack workspace this token belongs to is no longer active.",
};

export function describeSlackHistoryError(code, channel) {
  const known = SLACK_HISTORY_ERRORS[code];
  if (known) return `${known} (${channel})`;
  if (!code) return `Could not read ${channel} from Slack.`;
  return `Slack refused to read ${channel}: ${code}.`;
}

const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;

// Everything readable without a model. No usable number means this is not a
// lead anything can act on, whatever else the post says.
export function readLead(text) {
  const body = String(text ?? "");
  const phones = extractPhones(body);
  return {
    phone: phones[0] ?? null,
    email: body.match(EMAIL)?.[0] ?? null,
    text: body,
    referral: isOutboundReferral(body),
  };
}

// Forms that this firm will send to another lawyer are marked Referral on the
// Slack post (the forms also misspell it Referal). That is a field to parse,
// not a judgement for the model: "referred by a friend" is not the same thing.
export function isOutboundReferral(text) {
  return /\breferr?als?\b/i.test(String(text ?? ""));
}

// Website, ads, and chatbot forms all carry a header or a Name + Phone pair.
// The classifier is told this is a PI firm, so it sometimes marks a real form
// fill (divorce, custody, a contact-us note) as not a lead. Those still asked
// to be contacted, so a usable number on one of these posts is enough.
export function looksLikeIntakeForm(text) {
  const body = String(text ?? "");
  if (/website lead to contact|meta form lead|new tiktok lead|new facebook lead|priority lead|new case is submitted/i.test(body)) {
    return true;
  }
  return /\bname\b/i.test(body) && /\bphone\b/i.test(body);
}

export function formFillIsALead({ phone, referral = false, isLead = false, text } = {}) {
  if (!phone) return false;
  if (referral || isLead) return true;
  return looksLikeIntakeForm(text);
}

// Intake Engine posts `_From Intake Engine landing page_` on every parent, and
// `📝 *Contract path*` only when the person reached Sign. Sign Flow then replies
// with a Contract sent notice (threaded when it can). The SMS wait is keyed off
// those two Contract lines, not the landing-page footer.
export const CONTRACT_PATH_WAIT_SECONDS = 5 * 60;
export const CONTRACT_PATH_MATCH_SECONDS = 30 * 60;

const MEMO = String.raw`(?:📝|:memo:)`;
const CONTRACT_PATH_RE = new RegExp(`${MEMO}\\s*\\*?contract path\\*?`, "i");
// Intake Engine: "📝 *Contract sent to be signed*". Sign Flow Slack: "*Contract sent* to *Name*".
const CONTRACT_SENT_RE = new RegExp(
  `(?:${MEMO}\\s*)?\\*?contract sent(?: to be signed)?\\*?`,
  "i",
);
// Quo Router mirrors outbound SMS into the lead thread. Sign Flow's Slack
// "Contract sent" note often never appears — the signing link SMS is the signal.
const SIGNING_LINK_RE = /https?:\/\/[^\s>|]+\/s\/[A-Za-z0-9_-]{6,}/i;
const OUTBOUND_TEXT_RE = /outbound text message/i;

/** Text sequence slugs that a Contract sent notice should replace. */
export const PRE_CONTRACT_TEXT_SLUGS = new Set([
  "new-lead",
  "qualified-lead",
  "more-info",
  "more_info",
  "referral",
  "qualified-lead-copy",
]);

export const CONTRACT_TEXT_SLUGS = [
  "contract-follow-up",
  "contract-followup",
  "contract_follow_up",
  "contract",
];

export function isContractPath(text) {
  return CONTRACT_PATH_RE.test(String(text ?? ""));
}

export function isContractSent(text) {
  const body = String(text ?? "");
  if (CONTRACT_SENT_RE.test(body)) return true;
  // Quo Router: 📤 *Outbound Text Message* … Message: … https://…/s/<slug>
  return OUTBOUND_TEXT_RE.test(body) && SIGNING_LINK_RE.test(body);
}

/** Client number on a Contract sent / Quo signing-link post (not the firm From: line). */
export function phoneFromContractNotice(text, firmPhones = []) {
  const body = String(text ?? "");
  if (OUTBOUND_TEXT_RE.test(body)) {
    // Outbound: To: is the client; From: is the firm line (often listed first).
    const to = body.match(/to:\s*[^\n]*?(\+?1?[\d\s().-]{8,}\d)/i);
    const toE164 = to ? normalizePhone(to[1]) : null;
    if (toE164) return toE164;
    return clientPhoneFromCallPost(body, firmPhones);
  }
  const labeled = body.match(/[•*]\s*phone:\s*([^\n]+)/i)?.[1]
    ?? body.match(/\bphone:\s*([^\n]+)/i)?.[1];
  if (labeled) {
    const fromLabel = normalizePhone(labeled) || extractPhones(labeled)[0];
    if (fromLabel) return fromLabel;
  }
  return readLead(body).phone;
}

export function isContractTextSlug(slug) {
  return CONTRACT_TEXT_SLUGS.includes(String(slug || "").toLowerCase());
}

export function isPreContractTextSlug(slug) {
  return PRE_CONTRACT_TEXT_SLUGS.has(String(slug || "").toLowerCase());
}

export function isMoreDetailsReply(text) {
  return /more details they added/i.test(String(text ?? ""));
}

export function isIntakeEngineLanding(text) {
  return /from intake engine landing page/i.test(String(text ?? ""));
}

// Quo Router writes whether the call was missed or Sona answered. Those
// numbers go on New lead follow-up when they are not already in a series.
// A human-handled lead call is left alone — someone at the firm already spoke.
export function isHumanHandledCall(text) {
  const body = String(text ?? "");
  if (/\bsona\b/i.test(body)) return false;
  return /\bhuman call completed\b/i.test(body)
    || /handled\s*by:\*?\s*\*?legal assistant/i.test(body);
}

/** Quo summary for a miss / empty connect — must not kill a text series. */
export function humanCallIsNoConnect(text) {
  const body = String(text ?? "");
  return /\bno\s*\(\s*no connect\s*\)/i.test(body)
    || /\bno actionable details\b/i.test(body)
    || /\bnothing to summarize\b/i.test(body)
    || /\bno details to summarize\b/i.test(body)
    || /\bno transcript received\b/i.test(body);
}

/**
 * Outbound from a firm Quo line (From: Leads … To: client). A no-connect still
 * leaves texts running. A reached call stops only at two minutes or more.
 */
export function humanCallIsOutboundFromFirm(text, firmPhones = []) {
  const ours = new Set(
    (Array.isArray(firmPhones) ? firmPhones : [])
      .map((phone) => normalizePhone(phone))
      .filter(Boolean),
  );
  const from = String(text ?? "").match(/from:\s*[^\n]*?(\+?1?[\d\s().-]{8,}\d)/i);
  const fromE164 = from ? normalizePhone(from[1]) : null;
  return Boolean(fromE164 && ours.has(fromE164));
}

export function readQuoRouterCall(text) {
  const body = String(text ?? "");
  if (isHumanHandledCall(body)) return null;
  if (/\bmissed call\b/i.test(body) || /hung up at phone menu/i.test(body)) {
    return { kind: "missed" };
  }
  if (/\bsona call completed\b/i.test(body) || /\bsona completed\b/i.test(body)) {
    return { kind: "sona" };
  }
  if (/handled\s*by:\*?\s*\*?sona\b/i.test(body)) return { kind: "sona" };
  return null;
}

export function clientPhoneFromCallPost(text, firmPhones = []) {
  const ours = new Set(
    (Array.isArray(firmPhones) ? firmPhones : [])
      .map((phone) => normalizePhone(phone))
      .filter(Boolean),
  );
  const from = String(text ?? "").match(/from:\s*[^\n]*?(\+?1?[\d\s().-]{8,}\d)/i);
  const to = String(text ?? "").match(/to:\s*[^\n]*?(\+?1?[\d\s().-]{8,}\d)/i);
  const fromE164 = from ? normalizePhone(from[1]) : null;
  const toE164 = to ? normalizePhone(to[1]) : null;
  if (fromE164 && !ours.has(fromE164)) return fromE164;
  if (toE164 && !ours.has(toE164)) return toE164;
  return extractPhones(text).find((phone) => !ours.has(phone)) ?? null;
}

export function firstNameFromCallPost(text) {
  const line = String(text ?? "").match(/from:\s*([^\n]+)/i)?.[1] ?? "";
  const name = line
    .replace(/<tel:[^|>]+\|([^>]+)>/gi, "$1")
    .replace(/\+?1?[\d\s().-]{8,}\d/g, "")
    .replace(/wireless caller/i, "")
    .replace(/\bunknown\b/i, "")
    .replace(/[()]/g, "")
    .trim();
  if (!name || /^(leads?|website|pool|n\/a|null)$/i.test(name)) return null;
  return name.split(/\s+/)[0] || null;
}

// Sona writes the Slack summary in English even when the caller spoke Spanish.
// An explicit "spoke Spanish" note or Language: line is a real signal. The
// English word "Spanish" inside a summary is not. CallRail does not label
// language on these posts.
export function languageFromCallPost(text) {
  const body = String(text ?? "");
  const labeled = body.match(/\blanguage:\s*([^\n]+)/i)?.[1] ?? "";
  if (/\b(spanish|español|espanol)\b/i.test(labeled) || /^\s*es\b/i.test(labeled)) return "es";
  if (/\b(english|inglés|ingles)\b/i.test(labeled) || /^\s*en\b/i.test(labeled)) return "en";
  if (/\b(spoke|speaking|spoken)\s+(in\s+)?spanish\b|\bin spanish\b/i.test(body)) return "es";
  if (/🌐\s*translation:/i.test(body)) return "es";
  return "en";
}

export function callIdFromCallPost(text) {
  return String(text ?? "").match(/\b(AC[a-zA-Z0-9]{12,})\b/)?.[1] ?? null;
}

export function callrailCallIdFromText(text) {
  const raw = String(text ?? "").match(/event_id=(CAL[0-9a-f]+)/i)?.[1];
  if (!raw) return null;
  return `CAL${raw.slice(3).toLowerCase()}`;
}

/** Campaign labels such as "RGV - PI ES", "ATX Spanish", "Form Leads - ES 4". */
export function languageFromCampaignLabel(value) {
  const label = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!label) return null;
  if (/\bESPA[NÑ]OL\b/i.test(label) && !/\bENGLISH\b/i.test(label)) return "es";
  if (/\bSPANISH\b/i.test(label) && !/\bENGLISH\b/i.test(label)) return "es";
  if (/\bENGLISH\b/i.test(label) && !/\b(?:ESPA[NÑ]OL|SPANISH)\b/i.test(label)) return "en";
  const spanish = /(?:^|[\s\-_/(])es(?:$|[\s\-_/)])/i.test(label);
  const english = /(?:^|[\s\-_/(])en(?:$|[\s\-_/)])/i.test(label);
  if (spanish && !english) return "es";
  if (english && !spanish) return "en";
  return null;
}

function languageFromQuery(query) {
  const params = new URLSearchParams(String(query ?? "").replace(/&amp;/gi, "&"));
  for (const key of ["lang", "hl", "locale", "language"]) {
    const value = (params.get(key) || "").trim().toLowerCase();
    if (value.startsWith("es")) return "es";
    if (value.startsWith("en")) return "en";
  }
  return languageFromCampaignLabel(params.get("utm_campaign") || params.get("campaign"));
}

function decodeTrackedUrl(href) {
  const cleaned = String(href ?? "").replace(/&amp;/gi, "&").trim();
  if (!/%[0-9a-f]{2}/i.test(cleaned)) return cleaned;
  try {
    return decodeURIComponent(cleaned);
  } catch {
    return cleaned;
  }
}

function languageFromDecodedUrl(href) {
  const trimmed = String(href ?? "").trim();
  if (!trimmed) return null;
  const query = trimmed.split("?")[1]?.split("#")[0] ?? "";
  if (query) {
    const fromQuery = languageFromQuery(query);
    if (fromQuery) return fromQuery;
  }
  if (/\/es(?:\/|$|\?|#)/i.test(trimmed)) return "es";
  if (/\/en(?:\/|$|\?|#)/i.test(trimmed)) return "en";
  return null;
}

function languageFromOneUrl(href) {
  const cleaned = decodeTrackedUrl(href).replace(/\|.*$/, "").replace(/[)>,.]+$/g, "");
  return languageFromDecodedUrl(cleaned);
}

/** CallRail Website Pool landing pages carry lang=es, /es/, or a Spanish campaign. */
export function languageFromLandingUrl(url) {
  const href = String(url ?? "").trim();
  if (!href) return null;
  const found = href.match(/https?:\/\/[^\s<>"']+/gi) ?? [];
  for (const candidate of found) {
    const language = languageFromOneUrl(candidate);
    if (language) return language;
  }
  return languageFromOneUrl(href);
}

function languageFromParamBag(params) {
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (typeof value === "string" || typeof value === "number") query.append(key, String(value));
  }
  const text = query.toString();
  if (!text) return null;
  return languageFromQuery(text);
}

function languageFromTouch(touch) {
  if (!touch || typeof touch !== "object") return null;
  return languageFromLandingUrl(touch.landing)
    || languageFromParamBag(touch.landing_page_url_params)
    || languageFromParamBag(touch.url_utm_params)
    || languageFromCampaignLabel(touch.campaign)
    || null;
}

/**
 * Website Pool calls keep language on the landing page, its query, or the campaign.
 * The tracker name "Website Pool" has none.
 */
export function languageFromCallrailPayload(row) {
  if (!row || typeof row !== "object") return null;
  const milestones = row.milestones && typeof row.milestones === "object" ? row.milestones : {};
  for (const key of ["first_touch", "lead_created"]) {
    const language = languageFromTouch(milestones[key]);
    if (language) return language;
  }
  const fromLanding = languageFromLandingUrl(row.landing_page_url) || languageFromLandingUrl(row.last_requested_url);
  if (fromLanding) return fromLanding;
  const fromCampaign = languageFromCampaignLabel(row.utm_campaign) || languageFromCampaignLabel(row.campaign);
  if (fromCampaign) return fromCampaign;
  for (const key of ["last_touch", "qualified"]) {
    const language = languageFromTouch(milestones[key]);
    if (language) return language;
  }
  return languageFromCallrailTracker(row.tracking_number_name || row.source_name || row.name);
}

/** Page views are newest-first. The oldest page is the landing page staff see in CallRail. */
export function languageFromPageViews(views) {
  if (!Array.isArray(views)) return null;
  for (const view of [...views].reverse()) {
    if (!view || typeof view !== "object") continue;
    const language = languageFromLandingUrl(view.page_url) || languageFromLandingUrl(view.referrer_url);
    if (language) return language;
  }
  return null;
}

/** CallRail tracker like "Google Call Ads - ATX ES". Website Pool has no language in the name. */
export function languageFromCallrailTracker(tracker) {
  const name = String(tracker ?? "").replace(/\s+/g, " ").trim();
  if (!name || !/call\s*ads?/i.test(name)) return null;
  if (/(?:^|[\s\-_/(])ES(?:$|[\s\-_)/])/i.test(name) || /\bESPA[NÑ]OL\b/i.test(name)) return "es";
  if (/(?:^|[\s\-_/(])EN(?:$|[\s\-_)/])/i.test(name) || /\bENGLISH\b/i.test(name)) return "en";
  return null;
}

const SPANISH_CUES = [
  "hola", "gracias", "por favor", "buenos", "buenas", "días", "tardes", "noches",
  "cómo", "está", "estoy", "llamar", "llamando", "accidente", "abogado", "número",
  "necesito", "ayuda", "puede", "quiero", "tiene", "cuando", "donde", "porque",
  "también", "pero", "usted", "nosotros", "ellos", "mensaje", "teléfono",
  "oficina", "caso", "español",
];

// What they actually said on the call, not the English Sona write-up. A couple
// of IVR words ("para español") are not enough — a Spanish conversation is.
export function languageFromSpokenText(text) {
  const lower = String(text ?? "").toLowerCase();
  if (!lower.trim()) return null;
  const cues = SPANISH_CUES.filter((word) => lower.includes(word)).length;
  const marks = (lower.match(/[áéíóúñ¿¡ü]/g) || []).length;
  if (cues >= 4 || (cues >= 2 && marks >= 3)) return "es";
  return "en";
}

// Missed and Sona texts only start for inbound calls to the public lead lines.
const LEAD_CALL_LINE = /^(leads?|rgv(?:\s+number)?|intake(?:\s+line)?|website(?:\s+pool)?)\b/i;

export function isQuoRouterLeadCall(text) {
  return /(?:qualified\s+)?lead call|lead\s*·\s*outside practice/i.test(String(text ?? ""));
}

export function calledLineFromCallPost(text, numbers = []) {
  const toRaw = String(text ?? "").match(/to:\s*([^\n]+)/i)?.[1] ?? "";
  const label = toRaw
    .replace(/<tel:[^|>]+\|([^>]+)>/gi, "$1")
    .replace(/\+?1?[\d\s().-]{8,}\d/g, "")
    .replace(/[()]/g, "")
    .trim();
  const digits = toRaw.match(/(\+?1?[\d\s().-]{8,}\d)/);
  const phone = digits ? normalizePhone(digits[1]) : null;
  const listed = (Array.isArray(numbers) ? numbers : []).find((row) => {
    const listedPhone = normalizePhone(row?.phone_e164 ?? row);
    return listedPhone && listedPhone === phone;
  });
  return { phone, label: listed?.label || label || null };
}

export function isLeadIntakeCallLine(label) {
  return LEAD_CALL_LINE.test(String(label ?? "").trim());
}

// Quo Router labels a return call or an existing/closed client. Those are
// already in a conversation — first-contact texts would land on top of it.
export function quoRouterCallIsOngoing(text) {
  const body = String(text ?? "");
  if (/lead:\s*\*?return call\b/i.test(body)) return true;
  if (/excluded\s*·\s*existing client/i.test(body)) return true;
  if (/closed client message/i.test(body)) return true;
  return false;
}

// Prefer the thread parent. A standalone "Contract sent" (no thread_ts) matches
// by phone, then the most recent waiting parent in that channel.
export function pickWaitingParent({ waiting = [], threadTs = null, phone = null } = {}) {
  const rows = Array.isArray(waiting) ? waiting : [];
  if (threadTs) {
    const threaded = rows.find((row) => row.slack_ts === threadTs);
    if (threaded) return threaded;
  }
  if (phone) {
    const matches = rows.filter((row) => row.phone_e164 === phone);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      return matches.slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
    }
  }
  if (threadTs) return null;
  if (rows.length === 1) return rows[0];
  if (rows.length > 1) {
    return rows.slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
  }
  return null;
}

// When the model returns no slug, or a slug that is not a router track, pick
// something the router is allowed to assign. New lead follow-up is the default
// sequence for hand starts — it is not a track — so an injury form with no slug
// lands on qualified-lead rather than a sequence that still says "accident".
// Tracks here may be switched off (not sending); assignment still uses them.
export function pickTrackSlug({ preferred, referral = false, tracks = [] } = {}) {
  const has = (slug) => tracks.some((track) => track.slug === slug);
  if (referral && has("referral")) return "referral";
  // The model must not dump a contact-us post onto referral. That track is
  // only for posts that contain the word Referral or Referal.
  if (preferred && preferred !== "new-lead" && preferred !== "referral" && has(preferred)) {
    return preferred;
  }
  if (has("qualified-lead")) return "qualified-lead";
  return tracks.find((track) => track.slug !== "referral")?.slug ?? null;
}

// The classifier only has two kinds. New lead follow-up is the hand-start
// default, not a kind — leftover slugs from when Qualified lead was off the
// menu still count as qualified. Referral is only the parsed form label.
export function kindSlug({ preferred, referral = false } = {}) {
  if (referral) return "referral";
  return "qualified-lead";
}

// Titles shown for a sequence slug. Slugs stay put so a running series and the
// router keep working when the staff-facing name changes.
export function describeTrackKind(slug) {
  if (!slug) return null;
  if (slug === "referral" || slug === "qualified-lead-copy") return "Web Referral";
  if (slug === "qualified-lead") return "Web Qualified";
  if (slug === "new-lead") return "Missed Call";
  if (slug === "more-info" || slug === "more_info") return "More Info";
  if (slug === "contract" || slug === "contract-follow-up" || slug === "contract-followup") return "Contract";
  return null;
}

// {{case_type}} is pasted after "your" / "su" in the texts, so strip a leading
// "your" the model sometimes adds, and keep it short enough for one SMS clause.
export function normalizeCaseType(value) {
  let text = String(value ?? "").replace(/\s+/g, " ").trim();
  text = text.replace(/^(your|su)\s+/i, "");
  text = text.replace(/^["'\u201c\u201d]+/, "").replace(/["'\u201c\u201d.]+$/g, "").trim();
  if (text.length > 80) {
    const cut = text.slice(0, 80);
    text = cut.replace(/\s+\S*$/, "") || cut;
  }
  return spokenCaseType(text) || null;
}

function firstTextLines(sequence) {
  const lines = [];
  if (sequence.body_en) lines.push(`Day (English): ${sequence.body_en}`);
  if (sequence.body_en_night) lines.push(`Night (English): ${sequence.body_en_night}`);
  if (sequence.body_en_alt) lines.push(`Alternate case types (English): ${sequence.body_en_alt}`);
  if (sequence.body_en_alt_night) {
    lines.push(`Alternate case types at night (English): ${sequence.body_en_alt_night}`);
  }
  if (sequence.body_es) lines.push(`Day (Spanish): ${sequence.body_es}`);
  if (sequence.body_es_night) lines.push(`Night (Spanish): ${sequence.body_es_night}`);
  if (sequence.body_es_alt) lines.push(`Alternate case types (Spanish): ${sequence.body_es_alt}`);
  if (sequence.body_es_alt_night) {
    lines.push(`Alternate case types at night (Spanish): ${sequence.body_es_alt_night}`);
  }
  return lines;
}

function listedAlternatePhrases(sequences) {
  const seen = new Set();
  const phrases = [];
  for (const sequence of sequences) {
    for (const phrase of parseCaseTypePhrases(sequence.alt_case_types)) {
      const key = phrase.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      phrases.push(phrase);
    }
  }
  return phrases;
}

// The user half of the classifier prompt. case_type has to be written against
// the first texts that will actually go out — otherwise the model describes
// the file ("sexual assault involving a clinic") and the night text reads
// "We got your sexual assault involving a clinic tonight".
export function buildClassificationUserPrompt(sequences, text) {
  const menu = sequences.length
    ? sequences.map((s) => `- ${s.slug}: ${s.name}${s.description ? ` — ${s.description}` : ""}`).join("\n")
    : "(none are set up yet — return sequence_slug: null, but still fill in everything else)";

  const firstTexts = sequences
    .map((sequence) => {
      const lines = firstTextLines(sequence);
      if (!lines.length) return null;
      return `${sequence.name} (${sequence.slug}):\n${lines.map((line) => `  ${line}`).join("\n")}`;
    })
    .filter(Boolean)
    .join("\n\n");

  const phrases = listedAlternatePhrases(sequences);
  const alternateRule = phrases.length
    ? `Some later texts switch to alternate copy when case_type contains one of these phrases: ${
      phrases.join(", ")
    }. If the case is that sort of case, write case_type as the matching phrase from that list (Spanish wording from the list when the text is in Spanish). Do not bury it as a generic accident.\n\n`
    : "";

  return `Sequences you may choose from:\n${menu}

{{case_type}} is pasted into these first texts. Write case_type so every sentence reads like a text you would send tonight. Never write other, otro, or otra — leave case_type null so the text says "your case". Clinics, cities, dates, and other parties go in case_detail, never in case_type.

${alternateRule}${firstTexts || "(no first texts on file yet)"}

The Slack post:
"""
${text}
"""`;
}
