import test from "node:test";
import assert from "node:assert/strict";

import { flattenSlackMessage, readLead, historyMessageToEvent, describeSlackHistoryError, isOutboundReferral, pickTrackSlug, describeTrackKind, kindSlug, normalizeCaseType, buildClassificationUserPrompt, looksLikeIntakeForm, formFillIsALead, isContractPath, isContractSent, phoneFromContractNotice, isMoreDetailsReply, isIntakeEngineLanding, pickWaitingParent, CONTRACT_PATH_WAIT_SECONDS, readQuoRouterCall, isHumanHandledCall, humanCallIsNoConnect, humanCallIsOutboundFromFirm, clientPhoneFromCallPost, firstNameFromCallPost, languageFromCallPost, languageFromLandingUrl, languageFromCallrailTracker, languageFromCallrailPayload, languageFromPageViews, callrailCallIdFromText, callIdFromCallPost, languageFromSpokenText, quoRouterCallIsOngoing, calledLineFromCallPost, isLeadIntakeCallLine, isQuoRouterLeadCall } from "../shared/leads.js";

// The four shapes actually posting into the lead channel. Kept verbatim rather
// than tidied, because the point of these tests is that real posts parse — a
// cleaned-up sample would prove nothing.
const WEBSITE = {
  text: "WEBSITE LEAD TO CONTACT\nThu, 20 Aug 2026 00:37:28 +0000\nNew Case is Submitted - Ramos James Law",
  blocks: [{
    type: "section",
    fields: [
      { type: "mrkdwn", text: "*Name*\nAmber" },
      { type: "mrkdwn", text: "*Email*\n<mailto:acel.hill135@gmail.com|acel.hill135@gmail.com>" },
      { type: "mrkdwn", text: "*Phone*\n8484676601" },
      { type: "mrkdwn", text: "*Comments*\nwas hit by a truck" },
    ],
  }],
};

const META_FORM = {
  text: "META FORM LEAD TO CONTACT\nName: Salvador Romero\nLanguage: Spanish\n"
    + "Phone: +12147723859\nEmail: Sromero65@icloud.com\n\n"
    + "Type of Accident: Resbalón y Caída\nInjuries: Sí\n\n"
    + "Campaign: Form Leads - ES 3 (CRM)\nAd Name: Retarget: Slip ES - SMS",
};

const WEB_CHAT = {
  text: ":fire: PRIORITY lead (qualified) — Ramos James Law\nQualified: :white_check_mark: Yes\n"
    + "Name: Caroline Sue Barnett\nPhone: 15128970458\nEmail: carolinebarnett49@gmail.com\n"
    + "Service: other\nFrom: <https://www.ramosjames.com/contact-us/?|ramosjames.com>\n"
    + "UTM: source=google / medium=cpc / campaign=1595317338",
};

const TIKTOK = {
  text: ":rotating_light: New TikTok Lead ... Name: Deborah Vargas ... "
    + "Phone: <tel:+19567133834|+1 956-713-3834> ... Email: vargasdeborah272@gmail.com ... "
    + "Injured: Yes ... When did it happen: Less than 6 months ... TikTok Lead ID: 7668484697474859294",
};

const FAMILY_LAW_WEBSITE = {
  text: "WEBSITE LEAD TO CONTACT\nSun, 20 Sep 2026 04:56:55 +0000\nNew Case is Submitted - Ramos James Law",
  blocks: [{
    type: "section",
    fields: [
      { type: "mrkdwn", text: "*Name*\nNelda" },
      { type: "mrkdwn", text: "*Email*\n<mailto:neldaybriones@gmail.com|neldaybriones@gmail.com>" },
      { type: "mrkdwn", text: "*Phone*\n7377037539" },
      { type: "mrkdwn", text: "*Comments*\nHola buenas noches necesito asesoría legal para Divorcio, custodia legal, manutención y separación de bienes" },
    ],
  }],
};

/* -------------------------------------------------------------- flattening */

test("a post that hides its content in block fields is still readable", () => {
  // The website form puts every field inside a section's `fields` array, so
  // reading event.text alone would find a header and nothing else.
  const text = flattenSlackMessage(WEBSITE);
  assert.match(text, /Amber/);
  assert.match(text, /8484676601/);
  assert.match(text, /was hit by a truck/);
});

test("Slack link markup is unwrapped rather than left as noise", () => {
  assert.match(flattenSlackMessage(WEBSITE), /acel\.hill135@gmail\.com/);
  assert.doesNotMatch(flattenSlackMessage(WEBSITE), /<mailto:/);
  assert.doesNotMatch(flattenSlackMessage(WEB_CHAT), /<https:/);
  assert.doesNotMatch(flattenSlackMessage(TIKTOK), /<tel:/);
});

test("attachment-only posts are read too", () => {
  const event = { attachments: [{ pretext: "New lead", text: "Jo Diaz, 512-555-0123, rear-ended" }] };
  assert.match(flattenSlackMessage(event), /Jo Diaz/);
  assert.match(flattenSlackMessage(event), /512-555-0123/);
});

test("an empty post flattens to nothing rather than throwing", () => {
  assert.equal(flattenSlackMessage({}), "");
  assert.equal(flattenSlackMessage(undefined), "");
  assert.equal(flattenSlackMessage({ blocks: [] }), "");
});

test("a payload that refers to itself does not hang", () => {
  const event = { text: "New lead 512-555-0123" };
  event.blocks = [{ type: "section", elements: [event] }];
  assert.match(flattenSlackMessage(event), /512-555-0123/);
});

/* ------------------------------------------------------------ the number */

test("every real source yields the right number", () => {
  // This is the field that must never be wrong — it decides who gets texted —
  // so it is read in code and never left to a model.
  const cases = [
    [WEBSITE, "+18484676601"],   // bare ten digits inside a block field
    [META_FORM, "+12147723859"], // already E.164
    [WEB_CHAT, "+15128970458"],  // eleven digits, no punctuation
    [TIKTOK, "+19567133834"],    // inside Slack's tel: markup
  ];
  for (const [event, expected] of cases) {
    assert.equal(readLead(flattenSlackMessage(event)).phone, expected);
  }
});

test("the campaign ID and lead ID are not mistaken for phone numbers", () => {
  // "campaign=1595317338" and "TikTok Lead ID: 7668484697474859294" are both
  // long digit runs sitting next to the real number.
  assert.equal(readLead(flattenSlackMessage(WEB_CHAT)).phone, "+15128970458");
  assert.equal(readLead(flattenSlackMessage(TIKTOK)).phone, "+19567133834");
});

test("a post with no number gives none rather than inventing one", () => {
  const text = flattenSlackMessage({ text: "Name: Jo\nEmail: jo@example.com\nplease email me" });
  assert.equal(readLead(text).phone, null);
});

/* ------------------------------------------------------------- the email */

test("the email comes through from each source", () => {
  assert.equal(readLead(flattenSlackMessage(WEBSITE)).email, "acel.hill135@gmail.com");
  assert.equal(readLead(flattenSlackMessage(META_FORM)).email, "Sromero65@icloud.com");
  assert.equal(readLead(flattenSlackMessage(TIKTOK)).email, "vargasdeborah272@gmail.com");
});

test("a post with no email is not a failure", () => {
  assert.equal(readLead("Name: Jo\nPhone: 512-555-0123").email, null);
});

test("a history row is turned into the same event the webhook would have sent", () => {
  // conversations.history omits `channel` on each message. Without it the
  // router would treat the post as belonging to some other channel and skip it.
  const event = historyMessageToEvent("C026G89PPSS", {
    type: "message",
    subtype: "bot_message",
    ts: "1777068000.000100",
    text: META_FORM.text,
    bot_profile: { name: "RJL" },
    app_id: "A123",
  });
  assert.equal(event.channel, "C026G89PPSS");
  assert.equal(event.subtype, "bot_message");
  assert.equal(event.bot_profile.name, "RJL");
  assert.equal(readLead(flattenSlackMessage(event)).phone, "+12147723859");
});

test("the Slack errors that actually happen are spelled out", () => {
  assert.match(describeSlackHistoryError("not_in_channel", "C026G89PPSS"), /invite/);
  assert.match(describeSlackHistoryError("missing_scope", "C026G89PPSS"), /manifest/);
  assert.match(describeSlackHistoryError("channel_not_found", "C026G89PPSS"), /private/);
  assert.match(describeSlackHistoryError("mystery", "C026G89PPSS"), /mystery/);
});

test("a form marked Referral is parsed as an outbound referral", () => {
  const marked = "WEBSITE LEAD TO CONTACT\nName: Jo\nPhone: 512-555-0123\nReferral: Yes";
  assert.equal(isOutboundReferral(marked), true);
  assert.equal(readLead(marked).referral, true);
  // The forms misspell it.
  assert.equal(isOutboundReferral("Type: Referal\nPhone: 512-555-0123"), true);
});

test("an ordinary injury form is not a referral", () => {
  assert.equal(isOutboundReferral(flattenSlackMessage(META_FORM)), false);
  assert.equal(isOutboundReferral(flattenSlackMessage(WEB_CHAT)), false);
  assert.equal(isOutboundReferral("Name: Jo\nPhone: 512-555-0123\nreferred by a friend"), false);
});

test("every real source is recognised as an intake form", () => {
  for (const event of [WEBSITE, META_FORM, WEB_CHAT, TIKTOK, FAMILY_LAW_WEBSITE]) {
    assert.equal(looksLikeIntakeForm(flattenSlackMessage(event)), true);
  }
});

test("a family-law website form with a number is still a lead", () => {
  const text = flattenSlackMessage(FAMILY_LAW_WEBSITE);
  const phone = readLead(text).phone;
  assert.equal(phone, "+17377037539");
  assert.equal(formFillIsALead({ phone, isLead: false, text }), true);
});

test("the classifier saying not a lead does not drop an intake form with a number", () => {
  const text = flattenSlackMessage(WEBSITE);
  assert.equal(formFillIsALead({
    phone: readLead(text).phone,
    isLead: false,
    text,
  }), true);
});

test("staff chatter without a form header is not forced onto a sequence", () => {
  const text = "Jon: that number 512-555-0123 is already a client";
  assert.equal(looksLikeIntakeForm(text), false);
  assert.equal(formFillIsALead({ phone: "+15125550123", isLead: false, text }), false);
});

test("an injury lead with no slug lands on qualified-lead, not the hand-start default", () => {
  const tracks = [
    { slug: "qualified-lead", is_active: false },
    { slug: "referral", is_active: false },
  ];
  assert.equal(pickTrackSlug({ tracks }), "qualified-lead");
  assert.equal(pickTrackSlug({ preferred: "qualified-lead", tracks }), "qualified-lead");
  assert.equal(pickTrackSlug({ preferred: "new-lead", tracks }), "qualified-lead");
  assert.equal(pickTrackSlug({
    preferred: "new-lead",
    tracks: [...tracks, { slug: "new-lead" }],
  }), "qualified-lead");
  assert.equal(pickTrackSlug({ referral: true, tracks }), "referral");
  assert.equal(pickTrackSlug({ preferred: "qualified-lead", referral: true, tracks }), "referral");
});

test("the model cannot put a lead on referral unless the post says referral", () => {
  const tracks = [
    { slug: "qualified-lead", is_active: false },
    { slug: "referral", is_active: false },
  ];
  assert.equal(pickTrackSlug({ preferred: "referral", tracks }), "qualified-lead");
  assert.equal(kindSlug({ preferred: "referral" }), "qualified-lead");
  assert.equal(pickTrackSlug({
    preferred: "referral",
    tracks: [{ slug: "referral" }],
  }), null);
  assert.equal(pickTrackSlug({ preferred: "referral", referral: true, tracks }), "referral");
});

test("the gray facts label qualified vs referral from the classifier slug", () => {
  assert.equal(describeTrackKind("qualified-lead"), "Web Qualified");
  assert.equal(describeTrackKind("referral"), "Web Referral");
  assert.equal(describeTrackKind("new-lead"), "Missed Call");
  assert.equal(describeTrackKind(null), null);
  assert.equal(kindSlug({ preferred: "new-lead" }), "qualified-lead");
  assert.equal(kindSlug({ preferred: "qualified-lead", referral: true }), "referral");
});

test("case type for texts is a short phrase, not a file label", () => {
  assert.equal(normalizeCaseType("sexual assault case"), "sexual assault case");
  assert.equal(normalizeCaseType("your car accident"), "car accident");
  assert.equal(normalizeCaseType("su accidente de auto"), "accidente de auto");
  assert.equal(normalizeCaseType("  \"slip and fall\".  "), "slip and fall");
  assert.equal(normalizeCaseType("other"), null);
  assert.equal(normalizeCaseType("Other"), null);
  assert.equal(normalizeCaseType("otro"), null);
  assert.equal(normalizeCaseType(""), null);
});

test("the classifier is shown the first texts case_type will be pasted into", () => {
  const prompt = buildClassificationUserPrompt([{
    slug: "qualified-lead",
    name: "Web Qualified",
    description: "Injured person this firm may represent",
    body_en: "Thank you for contacting us about your {{case_type}}.",
    body_en_night: "We got your {{case_type}} tonight. Could you tell us a little more about when and where it happened?",
  }], "Name: Nicholas\nPhone: 512-788-6991\nKind Clinic, sexual assault");
  assert.match(prompt, /We got your \{\{case_type\}\} tonight/);
  assert.match(prompt, /Thank you for contacting us about your \{\{case_type\}\}/);
  assert.match(prompt, /reads like a text you would send tonight/);
  assert.match(prompt, /Never write other, otro, or otra/);
  assert.match(prompt, /Kind Clinic, sexual assault/);
  assert.match(prompt, /qualified-lead: Web Qualified/);
});

test("the classifier is told which phrases switch a text onto alternate copy", () => {
  const prompt = buildClassificationUserPrompt([{
    slug: "qualified-lead",
    name: "Qualified lead",
    alt_case_types: ["wrongful death", "sexual assault"],
    body_en: "Thank you for contacting us about your {{case_type}}.",
    body_en_alt: "We are so sorry about your {{case_type}}.",
  }], "Name: Ana\nPhone: 512-555-0100\nwrongful death");
  assert.match(prompt, /wrongful death, sexual assault/);
  assert.match(prompt, /Alternate case types \(English\): We are so sorry about your \{\{case_type\}\}/);
});

test("Intake Engine contract-path markers are recognised, and ordinary forms are not", () => {
  const parent = "_From Intake Engine landing page_\n📝 *Contract path*\nName: Jo\nPhone: 512-555-0123";
  assert.equal(isIntakeEngineLanding(parent), true);
  assert.equal(isContractPath(parent), true);
  assert.equal(isContractSent(parent), false);
  assert.equal(isContractPath(flattenSlackMessage(WEBSITE)), false);
  assert.equal(isContractPath(":memo: *Contract path*"), true);
  assert.equal(isContractSent("📝 *Contract sent to be signed*"), true);
  assert.equal(isContractSent(":memo: *Contract sent to be signed*\nhttps://sign.example/abc"), true);
  assert.equal(isContractSent("*Contract sent* to *Señor Serna*\n• Phone: +15124399196"), true);
  assert.equal(isContractSent("📝 *Contract sent to be signed*\nto *Ana*\n• Phone: 512-555-0100"), true);
  assert.equal(isContractSent(":pencil: No follow-up texts — a signing link was sent."), false);
  assert.equal(isContractSent("Contract path"), false);
  const quoSigning = [
    "📤 *Outbound Text Message*",
    "From: Leads (+15127643037)",
    "To: +15124399196",
    "Message: Hola Obed, complete aquí:",
    "https://ramos-james-law-document.up.railway.app/s/aKZuX1p9jxhKBk",
  ].join("\n");
  assert.equal(isContractSent(quoSigning), true);
  assert.equal(
    phoneFromContractNotice(quoSigning, ["+15127643037"]),
    "+15124399196",
  );
  assert.equal(
    isContractSent("📤 *Outbound Text Message*\nFrom: Leads (+15127643037)\nTo: +15124399196\nMessage: Thanks for calling."),
    false,
  );
  assert.equal(
    isContractSent("💬 *New Text Message*\nFrom: +15124399196\nTo: Leads\nMessage: https://ramos-james-law-document.up.railway.app/s/aKZuX1p9jxhKBk"),
    false,
  );
  assert.equal(
    phoneFromContractNotice("📝 *Contract sent to be signed*\nto *Ana*\n• Phone: +15125550100"),
    "+15125550100",
  );
  assert.equal(isMoreDetailsReply("More details they added\nHurt my back yesterday"), true);
  assert.equal(isMoreDetailsReply("📝 *Contract sent to be signed*"), false);
  assert.equal(CONTRACT_PATH_WAIT_SECONDS, 5 * 60);
});

test("a Contract sent reply prefers the thread parent, then a matching number", () => {
  const waiting = [
    { slack_ts: "111.1", phone_e164: "+15125550111", created_at: "2026-09-21T18:00:00Z" },
    { slack_ts: "222.2", phone_e164: "+15125550222", created_at: "2026-09-21T18:01:00Z" },
  ];
  assert.equal(pickWaitingParent({ waiting, threadTs: "111.1" }).slack_ts, "111.1");
  assert.equal(pickWaitingParent({ waiting, phone: "+15125550222" }).slack_ts, "222.2");
  assert.equal(pickWaitingParent({ waiting, threadTs: "999.9", phone: "+15125550111" }).slack_ts, "111.1");
  assert.equal(pickWaitingParent({ waiting, threadTs: "999.9" }), null);
  assert.equal(pickWaitingParent({ waiting }).slack_ts, "222.2");
  assert.equal(pickWaitingParent({
    waiting: [waiting[1]],
    phone: null,
  }).slack_ts, "222.2");
});

const MISSED_CALL = "📞 *Missed Call*\nFrom: Wireless Caller +17374192596\nTo: Website Pool +19562532287";
const SONA_LEAD = "📋 *Lead Call*\nHandled By: Sona\nFrom: Wizard Herrera +15125550123\nTo: Leads (+15127643037)";
const SONA_THREAD = "🤖 *Sona Call Completed*\nFrom: Jackie +17374190011\nTo: Leads +15127643037";
const HUMAN_LEAD = "🧑 *Human Call Completed*\nHandled By: Legal Assistant\nFrom: Jo Diaz +15125550999\nTo: Leads +15127643037";
const FIRM_LINES = ["+19562532287", "+15127643037"];

test("Quo Router missed and Sona posts are recognised, human-handled calls are not", () => {
  assert.deepEqual(readQuoRouterCall(MISSED_CALL), { kind: "missed" });
  assert.deepEqual(readQuoRouterCall("☎️ *HUNG UP AT PHONE MENU URGENT* ☎️\nFrom: +15125550000"), { kind: "missed" });
  assert.deepEqual(readQuoRouterCall(SONA_LEAD), { kind: "sona" });
  assert.deepEqual(readQuoRouterCall(SONA_THREAD), { kind: "sona" });
  assert.deepEqual(readQuoRouterCall("*Handled By:* Sona\nFrom: +15125550111"), { kind: "sona" });
  assert.equal(readQuoRouterCall(HUMAN_LEAD), null);
  assert.equal(isHumanHandledCall(HUMAN_LEAD), true);
  assert.equal(isHumanHandledCall(SONA_LEAD), false);
  assert.equal(readQuoRouterCall(flattenSlackMessage(WEBSITE)), null);
});

const HUMAN_NO_CONNECT = "🧑 *Human Call Completed*\nFrom: Leads (+15127643037)\nTo: +19075210711\nSummary:\n• This call had no actionable details to summarize.\nLead: No (No connect)";
const HUMAN_OUTBOUND_REACHED = "🧑 *Human Call Completed*\nHandled By: Jissela Calix\nFrom: Leads (+15127643037)\nTo: +15127899297\nSummary:\n• Ural Jarman is seeking assistance regarding a deceptive business contract.\nLead: Lead · Outside practice";

test("no-connect outbound human calls are not a reached conversation; a real outbound talk is", () => {
  assert.equal(humanCallIsNoConnect(HUMAN_NO_CONNECT), true);
  assert.equal(humanCallIsNoConnect(HUMAN_LEAD), false);
  assert.equal(humanCallIsNoConnect(HUMAN_OUTBOUND_REACHED), false);
  assert.equal(humanCallIsOutboundFromFirm(HUMAN_NO_CONNECT, FIRM_LINES), true);
  assert.equal(humanCallIsOutboundFromFirm(HUMAN_OUTBOUND_REACHED, FIRM_LINES), true);
  assert.equal(humanCallIsOutboundFromFirm(HUMAN_LEAD, FIRM_LINES), false);
  assert.equal(clientPhoneFromCallPost(HUMAN_NO_CONNECT, FIRM_LINES), "+19075210711");
  assert.equal(clientPhoneFromCallPost(HUMAN_OUTBOUND_REACHED, FIRM_LINES), "+15127899297");
});

test("the client number is the From line, not a firm Quo line", () => {
  assert.equal(clientPhoneFromCallPost(MISSED_CALL, FIRM_LINES), "+17374192596");
  assert.equal(clientPhoneFromCallPost(SONA_LEAD, FIRM_LINES), "+15125550123");
  assert.equal(firstNameFromCallPost(SONA_LEAD), "Wizard");
  assert.equal(firstNameFromCallPost(MISSED_CALL), null);
  assert.equal(languageFromCallPost("Language: Spanish\nFrom: Ana +15125550100"), "es");
  assert.equal(languageFromCallPost(SONA_THREAD), "en");
  assert.equal(
    languageFromCallPost("🤖 *Sona Call Completed*\nSummary:\n• Caller asked about a Spanish-speaking doctor"),
    "en",
  );
  assert.equal(callIdFromCallPost("View in Quo (https://my.quo.com/inbox?call=ACea724hac8c30465bcbcff0b76e4c1c7b)"), "ACea724hac8c30465bcbcff0b76e4c1c7b");
  assert.equal(languageFromSpokenText(""), null);
  assert.equal(
    languageFromSpokenText("Caller reported a car accident and asked to speak with an attorney."),
    "en",
  );
  assert.equal(
    languageFromSpokenText("Hola, necesito ayuda, tuve un accidente y quiero un abogado por favor."),
    "es",
  );
});

test("Intake Engine Slack cards with Language: or ?lang=es are Spanish", () => {
  const card = [
    ":large_green_circle: *New lead* · Car - contract",
    "_From Intake Engine landing page_",
    "*Migue Bernardo Espinoza Rosas*",
    "Source: google / cpc · campaign 23324289598",
    "Language: Spanish",
    "Landing page: https://start.ramosjames.com/car?lang=es&campaignid=23324289598&gad_source=2",
    "",
    "*Details*",
    "• *Full name:* Migue Bernardo Espinoza Rosas",
    "• *Phone number:* 5129640562",
  ].join("\n");
  assert.equal(languageFromLandingUrl(card), "es");
  assert.equal(languageFromCallPost(card), "es");
  assert.equal(
    languageFromLandingUrl(
      "_From Intake Engine landing page_\nLanding page: https://start.ramosjames.com/car?lang=es",
    ),
    "es",
  );
});

test("CallRail landing page lang=es is Spanish, and Call Ads ES trackers are too", () => {
  const landing = "https://start.ramosjames.com/general?lang=es&campaignid=23384619808&adgroupid=&gad_source=2";
  assert.equal(languageFromLandingUrl(landing), "es");
  assert.equal(languageFromLandingUrl("https://start.ramosjames.com/general?lang=en&gclid=abc"), "en");
  assert.equal(languageFromLandingUrl("https://start.ramosjames.com/general"), null);
  assert.equal(languageFromCallrailTracker("Google Call Ads - ATX ES"), "es");
  assert.equal(languageFromCallrailTracker("Website Pool"), null);
  assert.equal(callrailCallIdFromText("https://app.callrail.com/calls?event_id=CALabc123def"), "CALabc123def");
  assert.equal(callrailCallIdFromText("https://app.callrail.com/calls?event_id=CALABC123DEF"), "CALabc123def");
  assert.equal(languageFromLandingUrl("https://www.ramosjames.com/es/"), "es");
  assert.equal(languageFromLandingUrl("https://www.ramosjames.com/general?lang%3Des"), "es");
  assert.equal(
    languageFromCallrailPayload({
      tracking_number_name: "Website Pool",
      milestones: { first_touch: { landing: "https://www.ramosjames.com/es/lesiones-personales/" } },
    }),
    "es",
  );
  assert.equal(
    languageFromCallrailPayload({ campaign: "ATX Spanish", tracking_number_name: "Website Pool" }),
    "es",
  );
  assert.equal(languageFromPageViews([
    { page_url: "https://www.ramosjames.com/contact" },
    { page_url: "https://www.ramosjames.com/es/?msclkid=abc" },
  ]), "es");
  assert.equal(languageFromPageViews([
    { page_url: "https://www.ramosjames.com/es/" },
    { page_url: "https://www.ramosjames.com/general?lang=en" },
  ]), "en");
});

test("an outbound Sona post uses the To number when From is the firm line", () => {
  const outbound = "🤖 *Sona Call Completed*\nFrom: Leads +15127643037\nTo: Ana Perez +15125550888";
  assert.equal(clientPhoneFromCallPost(outbound, FIRM_LINES), "+15125550888");
  assert.equal(firstNameFromCallPost(outbound), null);
});

test("missed and Sona texts start for calls to Leads, RGV, Intake, or Website Pool", () => {
  assert.equal(isLeadIntakeCallLine(calledLineFromCallPost(SONA_LEAD).label), true);
  assert.equal(isLeadIntakeCallLine(calledLineFromCallPost("📞 *Missed Call*\nTo: RGV Number +19563137771").label), true);
  assert.equal(isLeadIntakeCallLine(calledLineFromCallPost("📞 *Missed Call*\nTo: Intake +15126010647").label), true);
  assert.equal(isLeadIntakeCallLine(calledLineFromCallPost(MISSED_CALL).label), true);
  assert.equal(isLeadIntakeCallLine(calledLineFromCallPost("📞 *Missed Call*\nTo: RJL Main Line +15125373369").label), false);
});

test("a first Sona lead call, including outside practice, is a start", () => {
  const sonaOutside = "📋 *Lead · Outside practice*\nHandled By: Sona\nFrom: +17444109719\nTo: Leads (+15127643037)\nSummary:\n• social security disability";
  assert.deepEqual(readQuoRouterCall(sonaOutside), { kind: "sona" });
  assert.equal(isQuoRouterLeadCall(sonaOutside), true);
  assert.equal(isLeadIntakeCallLine(calledLineFromCallPost(sonaOutside).label), true);
  assert.equal(quoRouterCallIsOngoing(sonaOutside), false);
  assert.equal(clientPhoneFromCallPost(sonaOutside, FIRM_LINES), "+17444109719");
});

test("Quo Router return calls and closed clients are already in a conversation", () => {
  assert.equal(quoRouterCallIsOngoing(`${SONA_THREAD}\nLead: Return call`), true);
  assert.equal(quoRouterCallIsOngoing("🤖 *Sona Call Completed*\nLead: *Return call*"), true);
  assert.equal(quoRouterCallIsOngoing("🔁 *Closed Client Message*\n📞 *Missed Call*\nFrom: +15125550111"), true);
  assert.equal(quoRouterCallIsOngoing("🤖 *Sona Call Completed*\nLead: Excluded · Existing client"), true);
  assert.equal(quoRouterCallIsOngoing(`${SONA_LEAD}\nSummary: rear-ended yesterday`), false);
  assert.equal(quoRouterCallIsOngoing(MISSED_CALL), false);
});
