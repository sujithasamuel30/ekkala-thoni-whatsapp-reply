#!/usr/bin/env node
/**
 * Ekkala Thoni Ministries — WhatsApp auto-reply webhook server.
 *
 * What it does:
 *  - Verifies Meta's webhook (GET /webhook).
 *  - Receives 1:1 incoming messages (POST /webhook): text + voice/audio.
 *  - Voice: downloads the audio, transcribes it locally with faster-whisper.
 *  - Classifies the text as prayer request, offering, joining, Zoom
 *    link, or slot booking (see classify.js). A daily-practice
 *    completion report ("Bible reading done" / "Prayer done" /
 *    "Memory verse done") gets NO reply at all (Sujitha, 2026-11-30).
 *  - Sends back the matching template IMAGE via the WhatsApp Cloud API.
 *  - Replies are DELAYED: they go out 2 hours after the member messages
 *    (REPLY_DELAY_HOURS, default 2), not immediately — Sujitha, 2026-11-21.
 *    Queued in pending-replies.json, so a restart doesn't lose them.
 *    Well inside WhatsApp's 24-hour service window.
 *  - If unclear, asks "Prayer request-a, Offering-a, illa Joining-a?
 *    1 / 2 / 3" (the "3" option appears only once the joining template
 *    file exists) and answers "1" with the prayer image, "2" with the
 *    offering image, "3" with the joining image.
 *  - Joining template not sent yet: joining messages are logged
 *    (event 'joining_no_template') and NOT auto-replied until Sujitha
 *    sends joining-welcome.jpg. No welcome wording is invented.
 *  - Logs every message, classification and reply to logs/replies.log.
 *  - Prayer Done shared lists (Jeba Veerargal): GET/POST /api/prayer-done
 *    — two shared lists per India day, stored in prayer-done.json:
 *    "Chain Prayer" (every day) and "Nation Prayer Done" (Mondays only,
 *    for the Monday Nation Prayer 7:30-10:00 PM). The GitHub Pages
 *    prayer-done.html page uses them.
 *
 * It NEVER touches groups: it only replies to 1:1 messages that arrive
 * at this webhook. It sends no daily reminders.
 *
 * Configuration (environment variables, or a `.env` file in this folder):
 *  WHATSAPP_PHONE_NUMBER_ID  Meta phone number ID (from Meta setup)
 *  WHATSAPP_ACCESS_TOKEN     Permanent access token (from Meta setup)
 *  WHATSAPP_VERIFY_TOKEN     Any secret string you choose; must match the
 *                            verify token entered in Meta's webhook setup
 *  PORT                      Port to listen on (default 3000)
 *  TEMPLATES_DIR             Folder with offering-thanks.jpg and
 *                            prayer-request.jpg
 *                            (default: ~/workspace/your_files/whatsapp-auto-reply-templates)
 *  WHISPER_MODEL             faster-whisper model: tiny (default) | base | small
 *  DRY_RUN                   Set to "1" to classify + log but NOT send
 *                            anything to Meta (for local testing without
 *                            credentials). Default: "1" when the token or
 *                            phone number ID is missing.
 *
 * Run:  node server.js        (loads .env if present)
 * The server needs a PUBLIC https URL for Meta's webhook — see SETUP.md.
 * Local testing without Meta: use the test-classifier.js script, or POST a
 * sample payload to /webhook with DRY_RUN=1.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { classify } = require('./classify');

// ---- load .env (simple parser, no dependency) ----
const ENV_PATH = path.join(__dirname, '.env');
if (fs.existsSync(ENV_PATH)) {
  for (const line of fs.readFileSync(ENV_PATH, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}

const PORT = parseInt(process.env.PORT || '3000', 10);
const PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID || '';
const ACCESS_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN || '';
const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || 'ekkala-thoni-verify';
const TEMPLATES_DIR = process.env.TEMPLATES_DIR ||
  path.join(process.env.HOME || '', 'workspace', 'your_files', 'whatsapp-auto-reply-templates');
const WHISPER_MODEL = process.env.WHISPER_MODEL || 'tiny';
const LOG_DIR = path.join(__dirname, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'replies.log');
const PENDING_FILE = path.join(__dirname, 'pending.json');
const REPLIES_FILE = path.join(__dirname, 'pending-replies.json');

// ---- Prayer Done shared lists (Jeba Veerargal, Sujitha 2026-12-04) ----
// Two shared lists per India day, stored in prayer-done.json:
//  - "prayer": Chain Prayer (every day) — "Chain Prayer done by [name]".
//    DAILY: clears every day at 4:30 AM IST (prayerDayStr).
//  - "nation": Nation Prayer Done (Mondays only, for the Monday Nation
//    Prayer 7:30-10:00 PM) — "Nation Prayer done by [name]".
//    WEEKLY (Sujitha, 2026-12-07): accumulates Monday -> Saturday
//    11:30 PM IST with NO daily reset; clears after Saturday 11:30 PM
//    IST and stays clear (Sunday, and Monday until the new points are
//    put in). Keyed by nationWeekStr (the Monday starting the week).
//  - "nationMonth": {month, weeks: {weekMonday: [names]}} — the MONTHLY
//    record (Sujitha, 2026-12-07): which names marked Nation done in
//    each week of the calendar month. Survives the Saturday weekly
//    clear; resets only when the calendar month (IST) changes. Powers
//    the monthly perfect box on the points page (names in EVERY week
//    of the month so far).
//  - "names" / "nationNames": custom names typed in by members whose
//    name is not in the fixed list (Sujitha, 2026-12-04). SEPARATE per
//    page (Sujitha, 2026-12-11): "names" is Chain Prayer only,
//    "nationNames" is Nation Prayer only — a name added on one page
//    never shows on the other. They NEVER clear — a typed name stays a
//    tappable option on its page, every day, while only the daily done
//    lists clear at 4:30 AM IST. English-typed names of known members
//    resolve to the Tamil name (NAME_ALIASES) and never go custom.
//  - "week": this week's Chain Prayer lists, {prayer-day date: [names]}
//    (Sujitha, 2026-12-05). Powers the Mon–Fri "perfect" list on
//    prayer-done.html: only members who tapped every day Monday..today.
//    Pruned to the current week on load; Saturday/Sunday never count.
//  - "history": {prayer-day date: [names]} — every past day's Chain
//    Prayer list, kept 31 days (Sujitha, 2026-12-16). At the 4:30 AM
//    IST reset the old day's list is saved here BEFORE the new day
//    starts empty, so yesterday's prayed list is never lost. The API
//    exposes the most recent past day as previousDate/previousPrayer.
// The GitHub Pages prayer-done.html page reads them (GET /api/prayer-done)
// and toggles names (POST {name, type}) so every member's phone sees the
// same lists. Chain Prayer is stored keyed by prayer-day date
// (YYYY-MM-DD, day starts 4:30 AM India time); when the stored date is
// not today's prayer day, the Chain list resets to empty (but "names"
// is kept). Nation Prayer is stored keyed by nationWeekStr (the Monday
// starting the week); it resets only when the week key changes — after
// Saturday 11:30 PM IST. Render's free-tier filesystem is ephemeral,
// so a container restart also resets the lists — acceptable, since the
// lists are per-day (Chain) / per-week (Nation) anyway.
const PRAYER_DONE_FILE = path.join(__dirname, 'prayer-done.json');
const PRAYER_DONE_NAMES = ['Sis. மல்லிகா ஜெயசிங்', 'Sis. கிருபா முனுசாமி', 'Sis. ஹெப்சி மோசஸ்', 'Sis. ஜேனட் செல்வின்', 'Sis. சுஜிதா', 'Sis. அனிதா D', 'Sis. ரூபி', 'Sis. சுபா', 'Sis. மங்களம்', 'Sis. தியாக ஜோதி', 'Sis. கிருபாவதி', 'Sis. ஜூலி நெல்சன்', 'Sis. ஜெர்லின்', 'Sis. செல்வகுமாரி', 'Sis. ரஜூலா', 'Sis. ஜாய்தாசன்', 'Sis. வசந்தா', 'Sis. ஜோஸ்பின் அணி', 'Sis. ஹில்சியா', 'Sis. ரோஸ்மேரி பிரான்சிஸ்', 'Sis. சாந்தி சுரேஷ்', 'Sis. ஸ்ரீலதா', 'Sis. ஸ்டெல்லா எஸ்தர்', 'Sis. கஸ்தூரி', 'Sis. ரோஸ் மேரி', 'Sis. பபிஷா ஆனந்த', 'Sis. மிஸ்பா கிங்', 'Sis. மிஸ்பா ஜெர்லின்', 'Sis. மீனாகுமாரி', 'Sis. ருக்மணி பிரேம்', 'Sis. ஆனந்த செல்வி', 'Sis. ஷர்லி', 'Sis. ஜெஸ்லி', 'Sis. ஷர்மி', 'Sis. செல்வி கோரேஸ்', 'Sis. அஜிலா', 'Sis. ஜெய செல்வி', 'Sis. அன்னாள்', 'Sis. மெர்சி', 'Sis. பொன்ராணி', 'Sis. ஏ. பெனிட்டா', 'Sis. சுஜி', 'Sis. கலைவாணி', 'Sis. விஜி', 'Sis. கிளாடிஸ் ஜெமிலா', 'Sis. ஜோஸ்பின் ஸ்டார்லின்', 'Sis. மேபிள்', 'Sis. சகுந்தலா', 'Sis. ஹேமலதா', 'Sis. பெட்டி', 'Sis. சுகந்தி', 'Sis. வனஜா', 'Sis. மேரி சேகர்', 'Sis. சத்தியவாணி', 'Sis. அணி', 'Sis. பிளசி', 'Sis. ஸ்டெல்லா கனகராஜ்', 'Sis. ஜாய் திலகம்', 'Sis. ஹெலன்', 'Sis. டோரா', 'Sis. சுமதி'];
// English spellings members type when they have no Tamil keyboard
// (Sujitha, 2026-12-11): the same person must never get a second box
// or a second Done mark in English — the name is saved in Tamil.
// Keys are normName() form (lowercase, no "Sis." prefix).
const NAME_ALIASES = {
  'mallika jeyasingh': 'Sis. மல்லிகா ஜெயசிங்', 'malliga jeyasingh': 'Sis. மல்லிகா ஜெயசிங்', 'mallika jaisingh': 'Sis. மல்லிகா ஜெயசிங்',
  'kiruba munusamy': 'Sis. கிருபா முனுசாமி', 'kirupa munusamy': 'Sis. கிருபா முனுசாமி', 'krupa munusamy': 'Sis. கிருபா முனுசாமி',
  'hepsi moses': 'Sis. ஹெப்சி மோசஸ்', 'hepsy moses': 'Sis. ஹெப்சி மோசஸ்', 'hepzi moses': 'Sis. ஹெப்சி மோசஸ்',
  'janet selvin': 'Sis. ஜேனட் செல்வின்', 'janet': 'Sis. ஜேனட் செல்வின்',
  'sujitha': 'Sis. சுஜிதா', 'sujeetha': 'Sis. சுஜிதா',
  'anitha d': 'Sis. அனிதா D', 'anita d': 'Sis. அனிதா D',
  'ruby': 'Sis. ரூபி', 'rubi': 'Sis. ரூபி',
  'suba': 'Sis. சுபா', 'subha': 'Sis. சுபா', 'shuba': 'Sis. சுபா',
  'mangalam': 'Sis. மங்களம்', 'mangalum': 'Sis. மங்களம்',
  'thiyaga jothi': 'Sis. தியாக ஜோதி', 'thiyaga jyothi': 'Sis. தியாக ஜோதி', 'thiaga jothi': 'Sis. தியாக ஜோதி',
  'kirubavathi': 'Sis. கிருபாவதி', 'kirubavadhi': 'Sis. கிருபாவதி', 'kirupavathy': 'Sis. கிருபாவதி',
  'julie nelson': 'Sis. ஜூலி நெல்சன்', 'juli nelson': 'Sis. ஜூலி நெல்சன்',
  'jerlin': 'Sis. ஜெர்லின்', 'jerline': 'Sis. ஜெர்லின்',
  'selvakumari': 'Sis. செல்வகுமாரி', 'selva kumari': 'Sis. செல்வகுமாரி',
  'rajula': 'Sis. ரஜூலா', 'rajoola': 'Sis. ரஜூலா',
  'joy dason': 'Sis. ஜாய்தாசன்', 'joydason': 'Sis. ஜாய்தாசன்', 'joy thasan': 'Sis. ஜாய்தாசன்',
  'vasantha': 'Sis. வசந்தா', 'vasantha sathiya': 'Sis. வசந்தா',
  'josphine ani': 'Sis. ஜோஸ்பின் அணி', 'josephine ani': 'Sis. ஜோஸ்பின் அணி', 'josphine anne': 'Sis. ஜோஸ்பின் அணி', 'josephine anne': 'Sis. ஜோஸ்பின் அணி',
  'hilsiya': 'Sis. ஹில்சியா', 'hilzia': 'Sis. ஹில்சியா', 'hilsia': 'Sis. ஹில்சியா',
  'rosemary francis': 'Sis. ரோஸ்மேரி பிரான்சிஸ்', 'rose mary francis': 'Sis. ரோஸ்மேரி பிரான்சிஸ்',
  'shanthi suresh': 'Sis. சாந்தி சுரேஷ்', 'santhi suresh': 'Sis. சாந்தி சுரேஷ்', 'shanti suresh': 'Sis. சாந்தி சுரேஷ்',
  'sri latha': 'Sis. ஸ்ரீலதா', 'srilatha': 'Sis. ஸ்ரீலதா', 'sree latha': 'Sis. ஸ்ரீலதா',
  'stella esther': 'Sis. ஸ்டெல்லா எஸ்தர்', 'stella esthar': 'Sis. ஸ்டெல்லா எஸ்தர்',
  'kasthuri': 'Sis. கஸ்தூரி', 'kasturi': 'Sis. கஸ்தூரி', 'kasthoori': 'Sis. கஸ்தூரி',
  'ani': 'Sis. அணி', 'anne': 'Sis. அணி', 'anee': 'Sis. அணி', 'anne ulthal': 'Sis. அணி', 'ani ulthal': 'Sis. அணி',
  'sakuntala': 'Sis. சகுந்தலா', 'sakunthala': 'Sis. சகுந்தலா', 'sagunthala': 'Sis. சகுந்தலா',
  'blesi': 'Sis. பிளசி', 'blessi': 'Sis. பிளசி',
  'stella kanakaraj': 'Sis. ஸ்டெல்லா கனகராஜ்', 'stella kanagaraj': 'Sis. ஸ்டெல்லா கனகராஜ்', 'ஸ்டெல்லா கணகராஜ்': 'Sis. ஸ்டெல்லா கனகராஜ்',
  'joy thilagam': 'Sis. ஜாய் திலகம்', 'joy thilakam': 'Sis. ஜாய் திலகம்', 'joythilagam': 'Sis. ஜாய் திலகம்', 'ஜாயதிலகம்': 'Sis. ஜாய் திலகம்',
  'helen': 'Sis. ஹெலன்', 'hellen': 'Sis. ஹெலன்',
  'dora': 'Sis. டோரா', 'dhora': 'Sis. டோரா',
  'sumathi': 'Sis. சுமதி', 'sumathy': 'Sis. சுமதி', 'sumathi stalin': 'Sis. சுமதி',
  'rose mary': 'Sis. ரோஸ் மேரி',
  'babisha ananth': 'Sis. பபிஷா ஆனந்த', 'babisha anand': 'Sis. பபிஷா ஆனந்த',
  'mispa king': 'Sis. மிஸ்பா கிங்', 'mizpa king': 'Sis. மிஸ்பா கிங்', 'misbah king': 'Sis. மிஸ்பா கிங்',
  'mispa jerlin': 'Sis. மிஸ்பா ஜெர்லின்', 'mizbah jerlin': 'Sis. மிஸ்பா ஜெர்லின்', 'misbah jerlin': 'Sis. மிஸ்பா ஜெர்லின்',
  'meenakumari': 'Sis. மீனாகுமாரி', 'meena kumari': 'Sis. மீனாகுமாரி',
  'rukmini prem': 'Sis. ருக்மணி பிரேம்', 'rukmani prem': 'Sis. ருக்மணி பிரேம்',
  'anantha selvi': 'Sis. ஆனந்த செல்வி', 'ananda selvi': 'Sis. ஆனந்த செல்வி', 'aanantha selvi': 'Sis. ஆனந்த செல்வி',
  'sharly': 'Sis. ஷர்லி', 'shirly': 'Sis. ஷர்லி',
  'jessly': 'Sis. ஜெஸ்லி', 'jesly': 'Sis. ஜெஸ்லி',
  'sharmy': 'Sis. ஷர்மி', 'sharmi': 'Sis. ஷர்மி', 'sharme': 'Sis. ஷர்மி',
  'selvi kores': 'Sis. செல்வி கோரேஸ்', 'selvi gores': 'Sis. செல்வி கோரேஸ்',
  'ajila': 'Sis. அஜிலா', 'ajilla': 'Sis. அஜிலா',
  'jeya selvi': 'Sis. ஜெய செல்வி', 'jaya selvi': 'Sis. ஜெய செல்வி',
  'annal': 'Sis. அன்னாள்', 'annaal': 'Sis. அன்னாள்',
  'mercy': 'Sis. மெர்சி', 'mercy deborah': 'Sis. மெர்சி',
  'ponrani': 'Sis. பொன்ராணி', 'ponraani': 'Sis. பொன்ராணி',
  'a benita': 'Sis. ஏ. பெனிட்டா', 'a. benita': 'Sis. ஏ. பெனிட்டா', 'benita': 'Sis. ஏ. பெனிட்டா',
  'suji': 'Sis. சுஜி', 'sujee': 'Sis. சுஜி',
  'kalaivani': 'Sis. கலைவாணி', 'kalai vani': 'Sis. கலைவாணி',
  'viji': 'Sis. விஜி', 'vijee': 'Sis. விஜி',
  'gladys jemila': 'Sis. கிளாடிஸ் ஜெமிலா', 'gladys jemilla': 'Sis. கிளாடிஸ் ஜெமிலா',
  'josphine starlin': 'Sis. ஜோஸ்பின் ஸ்டார்லின்', 'josephine starlin': 'Sis. ஜோஸ்பின் ஸ்டார்லின்',
  'mabel': 'Sis. மேபிள்', 'maybel': 'Sis. மேபிள்',
  'hemalatha': 'Sis. ஹேமலதா', 'hema latha': 'Sis. ஹேமலதா',
  'betty': 'Sis. பெட்டி', 'betti': 'Sis. பெட்டி',
  'suganthi': 'Sis. சுகந்தி', 'sugandhi': 'Sis. சுகந்தி',
  'vanaja': 'Sis. வனஜா', 'vanajaa': 'Sis. வனஜா',
  'mary sekar': 'Sis. மேரி சேகர்', 'mary shekar': 'Sis. மேரி சேகர்',
  'sathiyavani': 'Sis. சத்தியவாணி', 'sathyavani': 'Sis. சத்தியவாணி', 'sathya vani': 'Sis. சத்தியவாணி',
};
const MAX_CUSTOM_NAMES = 200;
const MAX_NAME_LEN = 60;
function normName(n) { return String(n || '').trim().replace(/\s+/g, ' ').replace(/^(sis|bro)\.\s*/i, '').replace(/[.,]+$/,'').toLowerCase(); }
function cleanName(n) { return String(n || '').trim().replace(/\s+/g, ' '); }
// Every displayed name carries the "Sis." prefix (Sujitha, 2026-12-04).
function withSis(n) { const c = cleanName(n); return /^sis\.\s/i.test(c) ? c : 'Sis. ' + c; }
function validCustomNames(a) {
  if (!Array.isArray(a)) return [];
  const seen = new Set();
  const out = [];
  for (const n of a) {
    const c = /^bro\.\s/i.test(cleanName(n)) ? cleanName(n) : withSis(n);
    if (!c || c.length > MAX_NAME_LEN) continue;
    // A fixed member (or an English alias of one) never stays a custom
    // name — the fixed Tamil box is the one box (Sujitha, 2026-12-11).
    if (canonicalName(c, [])) continue;
    const k = normName(c);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
    if (out.length >= MAX_CUSTOM_NAMES) break;
  }
  return out;
}
// Canonical spelling of a name: the fixed-23 or custom spelling if the
// name is already known (case/whitespace-insensitive), else null.
function canonicalName(input, names) {
  const k = normName(input);
  if (NAME_ALIASES[k]) return NAME_ALIASES[k];
  for (const n of PRAYER_DONE_NAMES.concat(names || [])) {
    if (normName(n) === k) return n;
  }
  // Typed/voice-typed duplicate guard (Sujitha, 2026-12-21): extra
  // words around a known full name (e.g. a prefix plus repeated
  // "and" / "அன்ட்") must resolve to that member's existing box,
  // never create a corrupted duplicate custom name. Require the
  // whole known name/alias as a contiguous phrase; longest wins,
  // so Stella Esther and Stella Kanakaraj stay separate.
  const filler = new Set(['and', 'அன்ட்', '&']);
  const toks = k.split(' ').filter((t) => t && !filler.has(t));
  const cleaned = toks.join(' ');
  if (NAME_ALIASES[cleaned]) return NAME_ALIASES[cleaned];
  const candidates = [];
  for (const alias of Object.keys(NAME_ALIASES)) candidates.push([alias, NAME_ALIASES[alias]]);
  for (const n of PRAYER_DONE_NAMES.concat(names || [])) candidates.push([normName(n), n]);
  candidates.sort((a, b) => b[0].length - a[0].length);
  const padded = ' ' + cleaned + ' ';
  for (const [phrase, target] of candidates) {
    if (phrase && phrase.length >= 3 && padded.includes(' ' + phrase + ' ')) return target;
  }
  return null;
}
// Daily-only merged identity (Sujitha 2026-12-29): ETM 1 சுமதி and the
// typed Sumàthi Stalin are the same sister; Daily keeps ONE name,
// 'Sis. Sumathi Stalin' (English, no accent). Chain/Nation keep சுமதி.
function isSumathiStalinName(n) {
  const k = normName(n).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return ['sumathi', 'sumathy', 'sumathi stalin', 'sumathy stalin', 'சுமதி', 'சுமதி ஸ்டாலின்'].includes(k);
}
function dailyCanonicalName(input, names) {
  if (isSumathiStalinName(input)) return 'Sis. Sumathi Stalin';
  return canonicalName(input, names);
}
function indiaDateStr(d) {
  const ist = new Date((d || new Date()).getTime() + 5.5 * 3600000);
  return ist.toISOString().slice(0, 10);
}
// Prayer day starts at 4:30 AM India time (Sujitha, 2026-12-16; was 6:30 AM): the
// done lists clear every day at 4:30 AM IST, not at midnight. So the
// "day" for the lists is the IST date after shifting back 4h30m.
function prayerDayStr(d) {
  const t = new Date((d || new Date()).getTime() + 5.5 * 3600000 - 4.5 * 3600000);
  return t.toISOString().slice(0, 10);
}
// Daily verse/reading/prayer day starts 3:45 AM IST = 5:15 PM EST
// (Sujitha standing rule 2026-12-29). Chain/JV keeps 4:30 AM IST above.
function dailyDayStr(d) {
  const t = new Date((d || new Date()).getTime() + 5.5 * 3600000 - 3.75 * 3600000);
  return t.toISOString().slice(0, 10);
}
// India-time Done timestamp (Sujitha, 2026-12-21): every Done mark
// records when it was tapped, shown in India time on the lists.
// Stored as {normName: 'YYYY-MM-DD HH:MM'} IST; old marks have no
// time and show none (never invented).
function indiaTimeStr(d) {
  const ist = new Date((d || new Date()).getTime() + 5.5 * 3600000);
  return ist.toISOString().slice(0, 10) + ' ' + ist.toISOString().slice(11, 16);
}
function cleanTimes(t, list) {
  const out = {};
  if (t && typeof t === 'object') {
    const keep = new Set((list || []).map(normName));
    for (const k of Object.keys(t)) {
      if (keep.has(k) && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(String(t[k]))) out[k] = String(t[k]);
    }
  }
  return out;
}

// ---- Monday–Friday "perfect" list (Sujitha, 2026-12-05) ----
// A box on the Chain Prayer Done page shows the members who tapped
// Chain Prayer Done on EVERY day from Monday through today (India
// prayer day). Strict: miss even one day and the name does not appear.
// Saturday/Sunday are NOT part of it and do not change the list; the
// week resets on Monday. The daily lists still clear at 4:30 AM IST
// exactly as before — the weekly record below only remembers each
// day's Chain Prayer list so the intersection can be computed.
function weekdayOf(dateStr) { // 0=Sun .. 6=Sat, for a YYYY-MM-DD date
  return new Date(dateStr + 'T12:00:00Z').getUTCDay();
}
function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function mondayOfWeek(dateStr) {
  return addDays(dateStr, -((weekdayOf(dateStr) + 6) % 7));
}
// Intersection of the Chain Prayer lists for Monday..today (or
// Monday..Friday on Sat/Sun). `week` is {date: [canonical names]}.
// A missing day counts as an empty list (nobody prayed that day, so
// nobody has prayed every day through today). Order follows the
// Monday list (tap order), which is stable all week.
function computePerfect(week, today) {
  const monday = mondayOfWeek(today);
  const friday = addDays(monday, 4);
  const through = today <= friday ? today : friday;
  const days = [];
  for (let d = monday; d <= through; d = addDays(d, 1)) days.push(d);
  let list = null;
  for (const d of days) {
    const names = Array.isArray(week[d]) ? week[d] : [];
    if (list === null) list = names.slice();
    else {
      const set = new Set(names.map(normName));
      list = list.filter((n) => set.has(normName(n)));
    }
  }
  return { list: list || [], days: days.length, from: monday, through };
}
// Nation Prayer week (Sujitha, 2026-12-07): the Nation done list runs
// Monday -> Saturday 11:30 PM IST with NO daily reset — whoever marks
// done at any point in the week stays on the list. After Saturday
// 11:30 PM IST it clears and stays clear (Sunday, and Monday until
// the new points are put in). The week key is the Monday (IST date)
// that starts the active week; during the cleared window (Sat 23:30
// IST through Sunday) the key is NEXT Monday, so the list is empty.
// Chain Prayer is NOT affected — it still resets daily at 4:30 AM IST.
function nationWeekStr(d) {
  const now = d || new Date();
  const ist = new Date(now.getTime() + 5.5 * 3600000);
  const wd = ist.getUTCDay(); // 0=Sun .. 6=Sat, IST
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const istDate = ist.toISOString().slice(0, 10);
  let monday = mondayOfWeek(istDate);
  if (wd === 0 && mins >= 23 * 60 + 30) monday = addDays(monday, 7); // Sujitha 2026-12-26: Nation list stays until Sunday night 11:30 PM IST every week, Monday fresh
  return monday;
}
// Monthly Nation perfect list (Sujitha, 2026-12-07): for each Nation
// week (Monday) the state keeps which names marked done that week, in
// `nationMonth.weeks` {weekMonday: [names]}. It SURVIVES the Saturday
// 11:30 PM weekly clear (the record is separate from the live list)
// and resets only when the calendar month (IST) changes. The monthly
// perfect list is the intersection of the done sets of every week of
// the current month that has started (week Monday <= today) — a name
// drops off if they miss a week. A week belongs to the month of its
// Monday. The current in-progress week counts with its live list, so
// the box fills as people mark done (same pattern as the Chain
// Mon–Fri perfect list, which is empty each morning and fills).
function computeNationMonthly(nationMonth, todayIst) {
  if (!nationMonth || typeof nationMonth.weeks !== 'object') return [];
  const month = todayIst.slice(0, 7);
  const weeks = Object.keys(nationMonth.weeks)
    .filter((w) => w.slice(0, 7) === month && w <= todayIst)
    .sort();
  if (!weeks.length) return [];
  let list = null;
  for (const w of weeks) {
    const names = Array.isArray(nationMonth.weeks[w]) ? nationMonth.weeks[w] : [];
    if (list === null) list = names.slice();
    else {
      const set = new Set(names.map(normName));
      list = list.filter((n) => set.has(normName(n)));
    }
  }
  return list || [];
}
// Public API shape: the stored state plus the computed Mon–Fri perfect
// list (Chain Prayer only). The raw `week` record stays server-side so
// the response stays small.
function publicState(state) {
  const perfect = computePerfect(state.week || {}, state.date);
  const histDates = Object.keys(state.history || {}).filter((d) => d < state.date).sort();
  const prevDate = histDates.length ? histDates[histDates.length - 1] : null;
  const previous = { date: prevDate, prayer: prevDate ? (state.history[prevDate] || []) : [] };
  return {
    date: state.date,
    nationWeek: state.nationWeek,
    nationMonthly: computeNationMonthly(state.nationMonth, indiaDateStr()),
    prayer: state.prayer,
    nation: state.nation,
    prayerTimes: state.prayerTimes || {},
    nationTimes: state.nationTimes || {},
    names: state.names || [],
    nationNames: state.nationNames || [],
    perfect: perfect.list,
    perfectDays: perfect.days,
    perfectFrom: perfect.from,
    perfectThrough: perfect.through,
    previousDate: previous.date,
    previousPrayer: previous.prayer,
  };
}
function loadPrayerDone() {
  const today = prayerDayStr();
  const nw = nationWeekStr();
  let stored = null;
  try { stored = JSON.parse(fs.readFileSync(PRAYER_DONE_FILE, 'utf8')); } catch { /* missing or bad file — start fresh */ }
  // Custom names survive a day rollover; only prayer/nation clear.
  const names = validCustomNames(stored && stored.names);
  const nationNames = validCustomNames(stored && stored.nationNames);
  const cleanList = (a) => {
    if (!Array.isArray(a)) return [];
    const out = [];
    for (const n of a) {
      const canon = canonicalName(n, names.concat(nationNames));
      if (canon && out.indexOf(canon) < 0) out.push(canon);
    }
    return out;
  };
  // Weekly record for the Mon–Fri perfect list: {prayer-day date:
  // [that day's Chain Prayer names]}. Pruned to this week (Monday..
  // today) so last week's names never leak into this week's list.
  // A day with no taps simply has no entry (counts as empty).
  const monday = mondayOfWeek(today);
  const week = {};
  const rawWeek = stored && stored.week && typeof stored.week === 'object' ? stored.week : {};
  for (const d of Object.keys(rawWeek)) {
    if (d >= monday && d <= today) week[d] = cleanList(rawWeek[d]);
  }
  // One-week repair (Sujitha, 2026-12-15): server restarts wiped the
  // Mon 14 + Tue 15 Dec 2026 Chain records, so the gift/perfect box
  // showed empty. Seed those two saved days when missing (this week
  // only; the monday check makes it inert from next week).
  if (monday === '2026-12-14') {
    if (!week['2026-12-14'] || !week['2026-12-14'].length) {
      week['2026-12-14'] = cleanList(['Sis. அணி', 'Sis. வசந்தா', 'Sis. ஜாய்தாசன்', 'Sis. ஜூலி நெல்சன்', 'Sis. சுஜிதா', 'Sis. ஜேனட் செல்வின்', 'Sis. ஸ்டெல்லா எஸ்தர்', 'Sis. ஸ்ரீலதா', 'Sis. கிருபா முனுசாமி', 'Sis. ரோஸ்மேரி பிரான்சிஸ்', 'Sis. ஹில்சியா']);
    }
    if (today >= '2026-12-15' && (!week['2026-12-15'] || !week['2026-12-15'].length)) {
      week['2026-12-15'] = cleanList(['Sis. சுஜிதா', 'Sis. கிருபா முனுசாமி', 'Sis. ஸ்ரீலதா', 'Sis. ஜேனட் செல்வின்', 'Sis. ஹில்சியா', 'Sis. அணி', 'Sis. கிருபாவதி', 'Sis. அனிதா D', 'Sis. சாந்தி சுரேஷ்', 'Sis. ஜாய்தாசன்', 'Sis. ரோஸ்மேரி பிரான்சிஸ்']);
    }
    // Wed 16 + Thu 17 Dec 2026 saved lists (same one-week repair,
    // 2026-12-18): a restart at the Fri 4:30 AM IST rollover wiped
    // them, so previous/perfect showed the wrong day. Seed only
    // when missing; exact lists from the pre-push snapshot.
    if (today >= '2026-12-16' && (!week['2026-12-16'] || !week['2026-12-16'].length)) {
      week['2026-12-16'] = cleanList(['Sis. ஸ்டெல்லா எஸ்தர்', 'Sis. ஜாய்தாசன்', 'Sis. சகுந்தலா', 'Sis. சுபா', 'Sis. வசந்தா', 'Sis. அனிதா D', 'Sis. ரோஸ்மேரி பிரான்சிஸ்', 'Sis. ஸ்ரீலதா', 'Sis. ஜேனட் செல்வின்', 'Sis. ஹில்சியா', 'Sis. சுஜிதா', 'Sis. அணி', 'Sis. செல்வகுமாரி']);
    }
    if (today >= '2026-12-17' && (!week['2026-12-17'] || !week['2026-12-17'].length)) {
      week['2026-12-17'] = cleanList(['Sis. அனிதா D', 'Sis. ஜாய்தாசன்', 'Sis. அணி', 'Sis. வசந்தா', 'Sis. சகுந்தலா', 'Sis. சுஜிதா', 'Sis. ஸ்ரீலதா', 'Sis. ஹில்சியா', 'Sis. ரோஸ்மேரி பிரான்சிஸ்', 'Sis. ஸ்டெல்லா எஸ்தர்', 'Sis. ஜேனட் செல்வின்']);
    }
    // Fri 18 Dec 2026 saved list (same one-week repair, 2026-12-18):
    // a restart wiped it, so Saturday perfect/previous showed wrong.
    // Exact list from the pre-push snapshot; seed only when missing.
    if (today >= '2026-12-18' && (!week['2026-12-18'] || !week['2026-12-18'].length)) {
      week['2026-12-18'] = cleanList(['Sis. ஹில்சியா', 'Sis. ஸ்டெல்லா எஸ்தர்', 'Sis. அணி', 'Sis. வசந்தா', 'Sis. ஜேனட் செல்வின்', 'Sis. சுஜிதா', 'Sis. சகுந்தலா', 'Sis. ஸ்ரீலதா', 'Sis. அனிதா D', 'Sis. கிருபா முனுசாமி']);
    }
  }
  // One-week repair (2026-12-21): pushing the Tuesday exam urgent
  // box restarted Render and wiped Monday 21-12-2026 Chain record,
  // so previous/perfect showed wrong. Exact list from the pre-push
  // snapshot; seed only when missing (inert from next week).
  if (monday === '2026-12-21') {
    if (today >= '2026-12-21' && (!week['2026-12-21'] || !week['2026-12-21'].length)) {
      week['2026-12-21'] = cleanList(['Sis. சுஜிதா', 'Sis. அனிதா D', 'Sis. ஸ்ரீலதா', 'Sis. ஹில்சியா', 'Sis. ரோஸ்மேரி பிரான்சிஸ்', 'Sis. ஜேனட் செல்வின்', 'Sis. சாந்தி சுரேஷ்', 'Sis. ஜூலி நெல்சன்', 'Sis. அணி', 'Sis. ஜாய்தாசன்', 'Sis. ஸ்டெல்லா எஸ்தர்', 'Sis. வசந்தா', 'Sis. ரூபி']);
    }
    // Tue 22 Dec 2026 saved list (same repair, 2026-12-22):
    // attendance roster push restarted Render and wiped it, so
    // previous/perfect showed Monday. Exact pre-push snapshot list.
    if (today >= '2026-12-22' && (!week['2026-12-22'] || week['2026-12-22'].indexOf('Sis. Rachel') < 0)) {
      week['2026-12-22'] = ['Sis. Rachel', 'Sis. அணி', 'Sis. ஜாய்தாசன்', 'Sis. சாந்தி சுரேஷ்', 'Sis. ஸ்ரீலதா', 'Sis. சுஜிதா', 'Sis. ஜூலி நெல்சன்', 'Sis. ஜேனட் செல்வின்', 'Sis. ரூபி', 'Sis. ஹில்சியா', 'Sis. ஸ்டெல்லா எஸ்தர்', 'Sis. வசந்தா', 'Sis. அனிதா D', 'Sis. சுபா'];
    }
    // Wed 23 + Thu 24 Dec 2026 saved lists (same repair, 2026-12-24):
    // Thursday pushes restarted Render and wiped Wednesday, so the
    // Mon-Thu perfect list dropped 11 -> 0 and previous showed Tue.
    // Exact lists from the daily backups (Wed perfect was 11).
    if (today >= '2026-12-23' && (!week['2026-12-23'] || week['2026-12-23'].indexOf('Sis. Rachel') < 0)) {
      week['2026-12-23'] = ['Sis. அணி', 'Sis. ஜேனட் செல்வின்', 'Sis. வசந்தா', 'Sis. ஜூலி நெல்சன்', 'Sis. சாந்தி சுரேஷ்', 'Sis. ஸ்டெல்லா எஸ்தர்', 'Sis. Rachel', 'Sis. ஜாய்தாசன்', 'Sis. ரூபி', 'Sis. அனிதா D', 'Sis. ஸ்ரீலதா', 'Sis. சுஜிதா'];
    }
    // Sat 26 Dec 2026 saved list (worship push wipe repair, 2026-12-26): exact pre-push snapshot.
    if (today >= '2026-12-27' && (!week['2026-12-26'] || week['2026-12-26'].indexOf('Sis. Rachel') < 0)) {
      week['2026-12-26'] = ["Sis. ஹில்சியா", "Sis. Rachel", "Sis. அணி", "Sis. ஸ்டெல்லா எஸ்தர்", "Sis. ரூபி", "Sis. ஜாய்தாசன்", "Sis. சாந்தி சுரேஷ்", "Sis. கிருபா முனுசாமி", "Sis. வசந்தா", "Sis. ரோஸ்மேரி பிரான்சிஸ்", "Sis. சுஜிதா", "Sis. ஸ்ரீலதா", "Sis. ஜேனட் செல்வின்"];
    }
    if (today >= '2026-12-25' && (!week['2026-12-24'] || !week['2026-12-24'].length)) {
      week['2026-12-24'] = ['Sis. ஸ்டெல்லா எஸ்தர்', 'Sis. ஜாய்தாசன்', 'Sis. வசந்தா', 'Sis. சாந்தி சுரேஷ்', 'Sis. ஜேனட் செல்வின்', 'Sis. சுஜிதா', 'Sis. அனிதா D', 'Sis. Rachel', 'Sis. ஹில்சியா', 'Sis. ஸ்ரீலதா', 'Sis. ரோஸ்மேரி பிரான்சிஸ்'];
    }
  }
  // Chain Prayer: DAILY (unchanged) — clears at 4:30 AM IST.
  // New shape: {date, prayer: [], nation: [], names: []}. Old shape
  // {date, done: []} (single list) migrates into the Chain Prayer list.
  let prayer = [];
  if (stored && stored.date === today) {
    prayer = Array.isArray(stored.prayer) ? stored.prayer
      : Array.isArray(stored.done) ? stored.done : [];
  }
  // Nation Prayer: WEEKLY (Sujitha, 2026-12-07) — accumulates Mon..
  // Sat 23:30 IST with no daily reset, then clears (new week key).
  // Independent of the daily prayer-day rollover, so a Tuesday load
  // still keeps Monday's nation names.
  const nation = (stored && stored.nationWeek === nw && Array.isArray(stored.nation)) ? stored.nation : [];
  // Monthly record (Sujitha, 2026-12-07): {month: 'YYYY-MM', weeks:
  // {weekMonday: [names]}} — which names marked done in each Nation
  // week of the month. Survives the Saturday weekly clear; resets
  // only when the calendar month (IST) changes. The current week's
  // set is synced from the live list (but never a future week — during
  // the Sat 23:30..Sun gap the key is next Monday, which is excluded).
  const istMonth = indiaDateStr().slice(0, 7);
  const nationMonth = (stored && stored.nationMonth && stored.nationMonth.month === istMonth && stored.nationMonth.weeks && typeof stored.nationMonth.weeks === 'object')
    ? stored.nationMonth
    : { month: istMonth, weeks: {} };
  if (nw <= indiaDateStr()) nationMonth.weeks[nw] = cleanList(nation);
  // Saved old lists (Sujitha, 2026-12-16): keep every past prayer
  // day's Chain list for 31 days. Sources, oldest first: stored
  // history, this week's record, and — at the 4:30 AM rollover — the
  // stored list from the day that just ended, saved here before the
  // new day starts empty below.
  const history = {};
  const histFloor = addDays(today, -31);
  const rawHist = stored && stored.history && typeof stored.history === 'object' ? stored.history : {};
  for (const d of Object.keys(rawHist)) {
    if (d >= histFloor && d < today) history[d] = cleanList(rawHist[d]);
  }
  for (const d of Object.keys(week)) {
    if (d < today && week[d].length) history[d] = week[d].slice();
  }
  if (stored && stored.date && stored.date !== today && stored.date >= histFloor && stored.date < today) {
    const oldList = cleanList(Array.isArray(stored.prayer) ? stored.prayer : Array.isArray(stored.done) ? stored.done : []);
    if (oldList.length) history[stored.date] = oldList;
  }
  // Permanent-protection seed (2026-12-29): Render free filesystem wipes on
  // restart/publish. Date/week-guarded exact lists return by themselves;
  // inert after this week. The 1-minute backup hook guards future lists.
  if (monday === '2026-12-28') {
    if (!week['2026-12-28'] || !week['2026-12-28'].length) week['2026-12-28'] = cleanList(['Sis. வசந்தா','Sis. சாந்தி சுரேஷ்','Sis. சுஜிதா','Sis. அணி','Sis. ஸ்டெல்லா எஸ்தர்','Sis. ஜூலி நெல்சன்','Sis. ஜேனட் செல்வின்','Sis. ஹில்சியா','Sis. ஸ்ரீலதா','Sis. ஹேமலதா','Sis. ரோஸ்மேரி பிரான்சிஸ்']);
    if (today === '2026-12-29' && !cleanList(prayer).length) prayer = ['Sis. ஜேனட் செல்வின்','Sis. அணி','Sis. ஸ்டெல்லா எஸ்தர்','Sis. வசந்தா','Sis. சாந்தி சுரேஷ்','Sis. சுஜிதா','Sis. ஜாய்தாசன்','Sis. ஹில்சியா','Sis. கிருபா முனுசாமி','Sis. ஸ்ரீலதா'];
  }
  let nationSeed = nation;
  if (nw === '2026-12-28' && !cleanList(nation).length) nationSeed = ['Sis. வசந்தா','Sis. அணி','Sis. ஜூலி நெல்சன்','Sis. ரூபி','Sis. ஸ்டெல்லா எஸ்தர்','Sis. ஷர்லி','Sis. ஹேமலதா','Sis. M.Josephine John','Sis. மல்லிகா ஜெயசிங்','Sis. ஸ்டெல்லா கனகராஜ்','Sis. சாந்தி சுரேஷ்','Sis. ஹில்சியா'];
  const seedNames = names.length ? names : (monday === '2026-12-28' ? ['Sis. Rachel'] : names);
  const seedNationNames = nationNames.length ? nationNames : (nw === '2026-12-28' ? ['Sis. M.Josephine John','Sis. ரேச்சல்'] : nationNames);
  const state = { date: today, nationWeek: nw, prayer: cleanList(prayer), nation: (nw==='2026-12-28'&&!cleanList(nation).length)?nationSeed:cleanList(nationSeed), names: seedNames, nationNames: seedNationNames, week, nationMonth, history };
  if (nw <= indiaDateStr()) state.nationMonth.weeks[nw] = state.nation.slice();
  state.prayerTimes = cleanTimes(stored && stored.date === today ? stored.prayerTimes : null, state.prayer);
  state.nationTimes = cleanTimes(stored && stored.nationWeek === nw ? stored.nationTimes : null, state.nation);
  state.week[today] = state.prayer.slice(); // keep today in sync
  return state;
}
function savePrayerDone(state) {
  try { fs.writeFileSync(PRAYER_DONE_FILE, JSON.stringify(state, null, 2)); }
  catch (e) { log({ event: 'prayer_done_save_error', error: String(e).slice(0, 200) }); }
}

// ---- Daily practice Done (home page, Sujitha 2026-12-16) ----
// Separate from Chain/Nation so those lists stay clean. Three lists per
// prayer day: "verse" (Memory Verse Done), "reading" (Bible Reading
// Done) and "prayer" (Prayer Done). Old combined reading+prayer marks
// are kept in both reading and prayer. Week record Mon..today.
const DAILY_DONE_FILE = path.join(__dirname, 'daily-done.json');
function loadDailyDone() {
  const today = dailyDayStr();
  let stored = null;
  try { stored = JSON.parse(fs.readFileSync(DAILY_DONE_FILE, 'utf8')); } catch {}
  const names = validCustomNames(stored && stored.names).filter((n) => !isSumathiStalinName(n));
  const clean = (a) => {
    if (!Array.isArray(a)) return [];
    const out = [];
    for (const n of a) { const c = dailyCanonicalName(n, names) || (/^bro\.\s/i.test(cleanName(n)) ? cleanName(n) : withSis(n)); if (c && out.indexOf(c) < 0) out.push(c); }
    return out;
  };
  const cleanGroups = (g) => {
    const out = {};
    if (g && typeof g === 'object') for (const k of Object.keys(g)) {
      if (['1','2','3','4'].includes(String(g[k]))) out[isSumathiStalinName(k) ? 'sumathi stalin' : normName(k)] = String(g[k]);
    }
    return out;
  };
  const monday = mondayOfWeek(today);
  const week = {};
  const rawWeek = stored && stored.week && typeof stored.week === 'object' ? stored.week : {};
  for (const d of Object.keys(rawWeek)) {
    if (d >= monday && d <= today) { const rd = clean(rawWeek[d] && rawWeek[d].reading); week[d] = { verse: clean(rawWeek[d] && rawWeek[d].verse), reading: rd, prayer: rawWeek[d] && Array.isArray(rawWeek[d].prayer) ? clean(rawWeek[d].prayer) : rd.slice(), groups: cleanGroups(rawWeek[d] && rawWeek[d].groups) }; }
  }
  const verse = stored && stored.date === today ? clean(stored.verse) : [];
  const reading = stored && stored.date === today ? clean(stored.reading) : [];
  const prayer = stored && stored.date === today ? (Array.isArray(stored.prayer) ? clean(stored.prayer) : reading.slice()) : [];
  const groups = stored && stored.date === today ? cleanGroups(stored.groups) : {};
  week[today] = { verse: verse.slice(), reading: reading.slice(), prayer: prayer.slice(), groups: { ...groups } };
  const remapTimes = (t) => { if (!t || typeof t !== 'object') return t; const o = {}; for (const k of Object.keys(t)) o[isSumathiStalinName(k) ? 'sumathi stalin' : k] = t[k]; return o; };
  const times = {
    verse: cleanTimes(remapTimes(stored && stored.date === today && stored.times ? stored.times.verse : null), verse),
    reading: cleanTimes(remapTimes(stored && stored.date === today && stored.times ? stored.times.reading : null), reading),
    prayer: cleanTimes(remapTimes(stored && stored.date === today && stored.times ? stored.times.prayer : null), prayer),
  };
  const customNames = { '1': [], '2': [], '3': [], '4': [] };
  const rawCustom = stored && stored.customNames && typeof stored.customNames === 'object' ? stored.customNames : {};
  for (const g of ['1','2','3','4']) {
    if (Array.isArray(rawCustom[g])) for (const n of rawCustom[g]) { const c = cleanName(n); if (c && !isSumathiStalinName(c) && !customNames[g].some((x) => normName(x) === normName(c))) customNames[g].push(c); }
  }
  return { date: today, verse, reading, prayer, groups, names, customNames, week, times };
}
function saveDailyDone(state) {
  try { fs.writeFileSync(DAILY_DONE_FILE, JSON.stringify(state, null, 2)); }
  catch (e) { log({ event: 'daily_done_save_error', error: String(e).slice(0, 200) }); }
}
function publicDailyDone(state) {
  const monday = mondayOfWeek(state.date);
  const friday = addDays(monday, 4);
  const through = state.date <= friday ? state.date : friday;
  let both = null;
  for (let d = monday; d <= through; d = addDays(d, 1)) {
    const day = state.week[d] || { verse: [], reading: [], prayer: [] };
    const dayPrayer = Array.isArray(day.prayer) ? day.prayer : day.reading;
    const dayBoth = day.verse.filter((n) => day.reading.some((m) => normName(m) === normName(n)) && dayPrayer.some((m) => normName(m) === normName(n)));
    if (both === null) both = dayBoth.slice();
    else { const s2 = new Set(dayBoth.map(normName)); both = both.filter((n) => s2.has(normName(n))); }
  }
  const byGroup = {};
  for (const g of ['1','2','3','4']) {
    byGroup[g] = {
      verse: state.verse.filter((n) => (state.groups || {})[normName(n)] === g),
      reading: state.reading.filter((n) => (state.groups || {})[normName(n)] === g),
      prayer: (state.prayer || []).filter((n) => (state.groups || {})[normName(n)] === g),
    };
  }
  const perfectByGroup = {};
  for (const g of ['1','2','3','4']) {
    let gb = null;
    for (let d = monday; d <= through; d = addDays(d, 1)) {
      const day = state.week[d] || { verse: [], reading: [], prayer: [], groups: {} };
      const dg = day.groups || {};
      const dayPrayer = Array.isArray(day.prayer) ? day.prayer : day.reading;
      const dayBoth = day.verse.filter((n) => dg[normName(n)] === g && day.reading.some((m) => normName(m) === normName(n)) && dayPrayer.some((m) => normName(m) === normName(n)));
      if (gb === null) gb = dayBoth.slice();
      else { const s2 = new Set(dayBoth.map(normName)); gb = gb.filter((n) => s2.has(normName(n))); }
    }
    perfectByGroup[g] = gb || [];
  }
  return { date: state.date, verse: state.verse, reading: state.reading, prayer: state.prayer || [], times: state.times || { verse: {}, reading: {}, prayer: {} }, groups: state.groups || {}, byGroup, perfectByGroup, names: state.names || [], customNames: state.customNames || { '1': [], '2': [], '3': [], '4': [] }, perfectBoth: both || [], perfectFrom: monday, perfectThrough: through, week: state.week || {}, monday };
}

// ---- Voice prayer points (Sujitha, 2026-12-05) ----
// Members send a NEW prayer point as a voice message from the Chain
// Prayer Done page (heading "புதிய ஜெப குறிப்புகளை தெரிவிக்க").
// The audio is stored AS-IS — no transcription, no text conversion —
// and Sujitha listens to it on the listen page
// (voice-prayer-points.html). Metadata lives in voice-points.json,
// audio files in voice-points/<id>.<ext>.
// NOTE: Render's free-tier filesystem is ephemeral — a container
// restart wipes the audio files and the list, just like the daily
// done lists. Voice points are short-lived by design (they show on
// the page for 2 days), so this is acceptable.
const VOICE_POINTS_DIR = path.join(__dirname, 'voice-points');
const VOICE_POINTS_FILE = path.join(__dirname, 'voice-points.json');
const MAX_VOICE_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_VOICE_ENTRIES = 200;
function voiceExt(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('ogg')) return 'ogg';
  if (m.includes('mp4') || m.includes('m4a')) return 'm4a';
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  if (m.includes('wav')) return 'wav';
  return 'webm';
}
function voiceMime(ext) {
  return { webm: 'audio/webm', ogg: 'audio/ogg', m4a: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav' }[ext] || 'audio/webm';
}
function loadVoicePoints() {
  try { const a = JSON.parse(fs.readFileSync(VOICE_POINTS_FILE, 'utf8')); if (!Array.isArray(a)) return [];
    for (const p of a) if (p && p.kind === 'memory-verse' && isSumathiStalinName(p.name)) p.name = 'Sumathi Stalin';
    return a; } catch { return []; }
}
function saveVoicePoints(list) {
  try { fs.writeFileSync(VOICE_POINTS_FILE, JSON.stringify(list, null, 2)); }
  catch (e) { log({ event: 'voice_points_save_error', error: String(e).slice(0, 200) }); }
}
// Worship songs (2026-12-11): 6 early-morning worship members upload
// 1 aaradhanai + 1 abishega song each; Sujitha chooses the day herself.
const WORSHIP_SONGS_DIR = path.join(__dirname, 'worship-songs');
const WORSHIP_SONGS_FILE = path.join(__dirname, 'worship-songs.json');
const deletedWorshipKeys=new Set(); // intentional deletes: guard must not restore these
const MAX_SONG_BYTES = 25 * 1024 * 1024;
function loadWorshipSongs() {
  try { const a = JSON.parse(fs.readFileSync(WORSHIP_SONGS_FILE, 'utf8')); return Array.isArray(a) ? a : []; } catch { return []; }
}
function saveWorshipSongs(list) {
  try { fs.writeFileSync(WORSHIP_SONGS_FILE, JSON.stringify(list, null, 2)); }
  catch (e) { log({ event: 'worship_songs_save_error', error: String(e).slice(0, 200) }); }
}
// Vedha Dhiyanam topic selections (2026-12-16): sister types name,
// chooses one sermon topic (Week 1-3), sends. One topic per sister;
// a chosen topic is hidden in the page and blocked here for others
// (Sujitha, 2026-12-17: choose pana part hide aganum).
const VEDHA_TOPICS_FILE = path.join(__dirname, 'vedha-topics.json');
function loadVedhaTopics() {
  try { const a = JSON.parse(fs.readFileSync(VEDHA_TOPICS_FILE, 'utf8')); return Array.isArray(a) ? a : []; } catch { return []; }
}
function saveVedhaTopics(list) {
  try { fs.writeFileSync(VEDHA_TOPICS_FILE, JSON.stringify(list, null, 2)); }
  catch (e) { log({ event: 'vedha_topics_save_error', error: String(e).slice(0, 200) }); }
}

// Ministry Attendance (Sujitha 2026-12-22): host marks Present/Absent
// per India date + part for the weekly-one-ministry prize counting.
// GET /api/attendance returns every record (backup); POST upserts one
// {date, part, host, hostPresent, hostAbsent, replacementHost,
// present[], added[]}; POST {ensure:true, record} restores only if
// missing; POST {delete:true, date, part} removes one record.
const ATTENDANCE_FILE = path.join(__dirname, 'attendance.json');
function loadAttendance() {
  try { const a = JSON.parse(fs.readFileSync(ATTENDANCE_FILE, 'utf8')); return Array.isArray(a) ? a : []; } catch { return []; }
}
function saveAttendance(list) {
  try { fs.writeFileSync(ATTENDANCE_FILE, JSON.stringify(list, null, 2)); }
  catch (e) { log({ event: 'attendance_save_error', error: String(e).slice(0, 200) }); }
}
function cleanAttendanceRecord(p) {
  const date = String(p.date || '').trim();
  const part = String(p.part || '').trim().slice(0, 60);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^[a-z0-9-]+$/.test(part)) return null;
  const names = (a) => (Array.isArray(a) ? a : []).map((n) => cleanName(n).slice(0, 80)).filter(Boolean).slice(0, 100);
  return {
    date, part,
    partTamil: cleanName(p.partTamil || '').slice(0, 120),
    host: cleanName(p.host || '').slice(0, 80),
    hostPresent: !!p.hostPresent,
    hostAbsent: !!p.hostAbsent,
    replacementHost: cleanName(p.replacementHost || '').slice(0, 80),
    present: names(p.present),
    added: names(p.added),
    replacements: (p.replacements && typeof p.replacements === 'object' && !Array.isArray(p.replacements))
      ? Object.fromEntries(Object.entries(p.replacements).slice(0, 100).map(([k, v]) => [cleanName(k).slice(0, 80), cleanName(v).slice(0, 80)]).filter(([k, v]) => k && v))
      : {},
    sentAt: typeof p.sentAt === 'string' && p.sentAt ? p.sentAt.slice(0, 40) : new Date().toISOString(),
  };
}

// Repeat block (Sujitha, 2026-12-15): a song sung/submitted within the
// last 2 months cannot be chosen again by anyone, same sister included.
const WORSHIP_REPEAT_MSG='ஏற்கனவே இந்தப் பாடல் பாடியாச்சு';
// Known submissions before this rule; kept so the block survives restarts
// that wipe worship-songs.json. Dates are the original submission days.
const WORSHIP_SEED_HISTORY=[
 {name:'Sis. ஜோஸ்பின் ஜான்',kind:'aaradhanai',text:'கர்த்தரை தெய்வமாக கொண்டோர்',receivedAt:'2026-12-14T12:00:00.000Z'},
 {name:'Sis. ஜோஸ்பின் ஜான்',kind:'abishegam',text:'தேற்றரவாளனே என்னைத் தேடி வந்தீரே',receivedAt:'2026-12-14T12:00:00.000Z'},
 {name:'Sis. சுபா',kind:'aaradhanai',text:'அனைத்தையும் அருளிடும்',receivedAt:'2026-12-15T12:00:00.000Z'},
 {name:'Sis. சுபா',kind:'abishegam',text:'அக்கினியில் நடந்து வந்தோம்',receivedAt:'2026-12-15T12:00:00.000Z'},
 {name:'Sung 2026-12-16',kind:'aaradhanai',text:'ஆகாதது எதுவுமில்ல',receivedAt:'2026-12-16T12:00:00.000Z'},
 {name:'Sung 2026-12-16',kind:'abishegam',text:'அசைவாடும் ஆவியே',receivedAt:'2026-12-16T12:00:00.000Z'},
 {name:'Sis. ஜாய் திலகம்',kind:'aaradhanai',text:'ஆதாரம் நீர் தான் ஐயா',receivedAt:'2026-12-18T12:00:00.000Z'},
 {name:'Sis. ஜாய் திலகம்',kind:'abishegam',text:'நிறைவான அபிஷேகம் தாரும்',receivedAt:'2026-12-18T12:00:00.000Z'},
 {name:'Sis. ரூபி ஜேசுதாஸ்',kind:'aaradhanai',text:'அக்கறையுள்ள தெய்வம்',receivedAt:'2026-12-18T12:00:00.000Z'},
 {name:'Sis. ரூபி ஜேசுதாஸ்',kind:'abishegam',text:'ராஜா உம் பிரசன்னம் போதுமையா',receivedAt:'2026-12-18T12:00:00.000Z'},
];
function normSongTitle(x){return String(x||'').split('\n')[0].toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');}
// Monday reset (Sujitha 2026-12-27): two-times count only this India week
// (Mon 00:00 IST); every Monday names return + count resets. Song history
// stays for the 2-month shadow/repeat block below.
function worshipWeekStartMs(now){const ist=new Date((now||new Date()).getTime()+5.5*3600000);const dow=(ist.getUTCDay()+6)%7;return Date.UTC(ist.getUTCFullYear(),ist.getUTCMonth(),ist.getUTCDate()-dow)-5.5*3600000;}
function inWorshipWeek(x){return new Date(x&&x.receivedAt||0).getTime()>=worshipWeekStartMs();}
// Per-day one pair (Sujitha 2026-12-29): one aaradhanai + one abishegam
// per sister per India day; another day she can choose again.
function worshipDayStartMs(now){const ist=new Date((now||new Date()).getTime()+5.5*3600000);return Date.UTC(ist.getUTCFullYear(),ist.getUTCMonth(),ist.getUTCDate())-5.5*3600000;}
function inWorshipDay(x){const t=new Date(x&&x.receivedAt||0).getTime();const d=worshipDayStartMs();return t>=d&&t<d+86400000;}
function isRecentWorshipDup(text){
 const cut=new Date();cut.setMonth(cut.getMonth()-2);
 const all=loadWorshipSongs().concat(WORSHIP_SEED_HISTORY);
 return all.some(s=>s.text&&normSongTitle(s.text)===normSongTitle(text)&&new Date(s.receivedAt||0)>=cut);
}
// Night Chain Prayer Done (Sujitha 2026-12-22): separate list for
// people who prayed in the Tuesday 7.30 PM meeting but are not JV
// members. Never mixes with JV Done/custom names. GET returns all
// (backup); POST {name} adds today's India-date entry (dedupe);
// POST {ensure:true, record} restores; POST {delete:true,date,name}.
const NIGHT_CHAIN_FILE = path.join(__dirname, 'night-chain-done.json');
function loadNightChain() {
  try { const a = JSON.parse(fs.readFileSync(NIGHT_CHAIN_FILE, 'utf8')); return Array.isArray(a) ? a : []; } catch { return []; }
}
function saveNightChain(list) {
  try { fs.writeFileSync(NIGHT_CHAIN_FILE, JSON.stringify(list, null, 2)); }
  catch (e) { log({ event: 'night_chain_save_error', error: String(e).slice(0, 200) }); }
}

// Jeeva Appam kids shared backup (2026-12-29): ticks/custom/deleted/archive
// sync to server so phone change/restart does not lose the list. Merge is
// union-only for ticks/names/archive; hook snapshot guards server wipes.
const KIDS_STATE_FILE = path.join(__dirname, 'jeeva-kids-state.json');
function loadKidsState(){try{const o=JSON.parse(fs.readFileSync(KIDS_STATE_FILE,'utf8'));return o&&typeof o==='object'?o:{}}catch{return{}}}
function saveKidsState(o){try{fs.writeFileSync(KIDS_STATE_FILE,JSON.stringify(o,null,2))}catch(e){log({event:'kids_state_save_error',error:String(e).slice(0,200)})}}
function mergeKidsState(cur,inc){
 const out={state:{...(cur.state||{})},customNames:[...(cur.customNames||[])],deletedNames:[...(cur.deletedNames||[])],archive:[...(cur.archive||[])]};
 for(const [k,v] of Object.entries(inc.state||{})) if(v) out.state[k]=v;
 for(const n of inc.customNames||[]) if(n&&!out.customNames.includes(n)) out.customNames.push(n);
 for(const n of inc.deletedNames||[]) if(n&&!out.deletedNames.includes(n)) out.deletedNames.push(n);
 for(const a of inc.archive||[]){const i=out.archive.findIndex(x=>x.weekStart===a.weekStart); if(i>=0){if((a.results||[]).length>=(out.archive[i].results||[]).length)out.archive[i]=a}else out.archive.push(a)}
 out.updatedAt=new Date().toISOString(); return out;
}
const DRY_RUN = true; // Auto-reply CANCELLED 2026-12-10 (Sujitha: "Adhu vendam cancel pannidalam") — forced on in code because this Render service was created manually, so the DRY_RUN env var in render.yaml never reaches it. To re-enable, restore: process.env.DRY_RUN === '1' || !PHONE_NUMBER_ID || !ACCESS_TOKEN
// Reply delay: the auto-reply goes out this long AFTER the member messages,
// not immediately (Sujitha, 2026-11-21 — "two hours"). Change with
// REPLY_DELAY_HOURS. Well inside WhatsApp's 24-hour service window.
const REPLY_DELAY_MS = (parseFloat(process.env.REPLY_DELAY_HOURS || '2') || 2) * 3600000;

// ---- clarification as a LIST message (Sujitha, 2026-11-25) ----
// Instead of asking the member to TYPE 1-5, send an interactive LIST:
// one "தேர்வு செய்யவும்" button that opens a list of options; the member
// taps one and the matching reply goes out. WhatsApp allows at most 10
// rows in one list; we have 7. The row id comes back as the member's
// answer (see handleMessage). Rows 6 and 7 are SEPARATE confirmation
// options — "is what you sent a prayer request?" / "is what you sent
// an offering?" — but they map to the same prayer / offering reply as
// rows 1 and 2. Sujitha's own wording, 2026-11-25.
const CLARIFY_BODY = 'நீங்கள் எதைப் பற்றி கேட்கிறீர்கள்? (கன்ஃபார்ம் செய்யுங்கள்)\nஒன்றை touch செய்யவும்.';
const CLARIFY_BUTTON = 'தேர்வு (select one)'; // max 20 chars for a list button — 'தேர்வு செய்யவும் (select one)' is 29, so the Tamil is shortened to 'தேர்வு' to fit '(select one)' (Sujitha, 2026-11-25)
const CLARIFY_ROWS = [
  { id: 'prayer', title: 'ஜெப குறிப்பு', description: 'ஜெப குறிப்பு அனுப்ப' },
  { id: 'offering', title: 'காணிக்கை', description: 'காணிக்கை (offering) பற்றிய விவரம் அறிய.' },
  { id: 'joining', title: 'குரூப்பில் சேர', description: 'புதிதாக குரூப்பில் சேர' },
  { id: 'zoom', title: 'ஜெபக்கூடுகை', description: 'ஜெபக்கூடுகையில் கலந்து கொள்ள' },
  { id: 'slot', title: 'ஸ்லாட் புக்', description: 'ஊழியங்களை செய்ய ஸ்லாட் புக் பண்ண' },
  { id: 'prayer-confirm', title: 'ஜெபக்குறிப்பா?', description: 'நீங்கள் அனுப்பி உள்ளது ஜெபக்குறிப்பா?' },
  { id: 'offering-confirm', title: 'காணிக்கையா?', description: 'நீங்கள் அனுப்பி உள்ளது காணிக்கையா?' },
];
// Row id -> reply kind. The two '-confirm' rows map to prayer / offering
// (same reply as rows 1 and 2).
const CLARIFY_ID_TO_KIND = {
  prayer: 'prayer',
  offering: 'offering',
  joining: 'joining',
  zoom: 'zoom',
  slot: 'slot',
  'prayer-confirm': 'prayer',
  'offering-confirm': 'offering',
};

const TEMPLATES = {
  prayer: path.join(TEMPLATES_DIR, 'prayer-request.jpg'),
  offering: path.join(TEMPLATES_DIR, 'offering-thanks.jpg'),
  // Joining welcome template — NOT sent yet by Sujitha. When she sends it,
  // save it as joining-welcome.jpg in TEMPLATES_DIR; no code change needed.
  // Until then, joining messages are logged (event 'joining_no_template')
  // and NOT auto-replied, so Sujitha can reply manually. The welcome
  // wording is never invented here.
  joining: path.join(TEMPLATES_DIR, 'joining-welcome.jpg'),
  // Slot booking template (Sujitha, 2026-11-25): dark-blue starry, same style
  // as the joining image. Text: "ஒவ்வொரு நாளும் வீட்டில் இருந்தபடியே
  // கர்த்தரோடு கூட சிறிது நேரம் செலவிட விரும்புகிறீர்களா? வாங்க! நாளைய
  // தினத்திற்காக ஸ்லாட்டுகளை Book செய்யுங்கள்! ஊழியங்களை செய்து
  // ஆசீர்வாதத்தை சுலபமாக பெற்றுக்கொள்ளுங்க!"
  slot: path.join(TEMPLATES_DIR, 'slot-booking.jpg'),
  // Zoom meeting template (Sujitha, 2026-11-25): dark-orange starry, same
  // style as the other templates. Sent as an image FIRST, then the Zoom
  // link + passcode as TEXT below it (the passcode must stay visible).
  zoom: path.join(TEMPLATES_DIR, 'zoom-meeting.jpg'),
  // Clarification template (Sujitha, 2026-11-25): purple starry, same style
  // as the other templates. "Praise the Lord sister!" on top, the question
  // in the center, "touch the button below" at the bottom. Sent as the
  // image HEADER of the clarification LIST message, with the
  // "தேர்வு (select one)" button below it.
  clarify: path.join(TEMPLATES_DIR, 'clarify-template.jpg'),
};

// Ekkala Thoni WhatsApp group joining link — sent with the joining reply
// as a real BUTTON ("Ekkala Thoni Link") the member taps to join.
// Change it with the JOINING_LINK env var; the default is the group's
// invite link from the slot website ("Join Ekkala Thoni Group").
const JOINING_LINK = process.env.JOINING_LINK || 'https://chat.whatsapp.com/F0mUV4iwdgjIRQO2MzymTO';
const JOINING_TEXT = `எக்காள தொனி குரூப்பில் சேர, இந்த link-ஐ தொடவும்:\n${JOINING_LINK}`;
// Body text for the joining BUTTON message (image header + button). Wrapped
// in *...* so WhatsApp renders it BOLD. Names the button explicitly, so
// members know exactly what to tap (Sujitha, 2026-11-21).
const JOINING_BODY = '*எக்காள தொனி குரூப்பில் சேர, கீழே உள்ள \'EKKALA THONI LINK\' என்கிற button-ஐ தொடவும்.*';
const JOINING_BUTTON_LABEL = 'EKKALA THONI LINK'; // max 20 chars (17) — ALL CAPS so it looks bigger and bolder

// ---- text reply (no image) for the prayer-meeting option ----
// Option 4 (prayer meeting): the Zoom link as tappable TEXT, not an image,
// so the member can tap it straight into the meeting. It stays TEXT (not a
// button) because the passcode must be visible as text.
const ZOOM_TEXT = 'ஜெபக்கூடுகையில் கலந்துகொள்ள Zoom link:\nhttps://zoom.us/j/7101504678\nPasscode: 123';
// Zoom now sends its template image + this text (sendZoomReply below), so
// TEXT_REPLY_KINDS is empty for now; kept for any future text-only kind.
const TEXT_REPLY_KINDS = {};

// ---- slot reply as a BUTTON (Sujitha, 2026-11-25) ----
// Option 5 (slot booking): NOT plain text — a real tappable BUTTON, like the
// joining "EKKALA THONI LINK" button. The body names the button; tapping it
// opens the slot website. No link printed in the text.
const SLOT_LINK = 'https://ekkala-thoni-slots.tiiny.site';
const SLOT_BUTTON_LABEL = 'SLOT BOOK'; // max 20 chars (9) — ALL CAPS so it looks bigger and bolder (WhatsApp does not let us set the button font size; caps is the way to make it look bigger, same as 'EKKALA THONI LINK')
const SLOT_BODY = 'ஊழியங்களை செய்ய ஸ்லாட் புக் பண்ண கீழே உள்ள button-ஐ touch செய்யவும்.';

fs.mkdirSync(LOG_DIR, { recursive: true });

// ---- logging ----
function log(entry) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
  fs.appendFileSync(LOG_FILE, line + '\n');
  console.log(line);
}

// ---- delayed reply queue (survives restarts) ----
// Replies wait REPLY_DELAY_MS after the member's message before going out.
// The queue is a JSON file, so a pending reply survives a server restart:
// on startup, due replies are picked up and sent by the timer below.
function loadReplies() {
  try { const a = JSON.parse(fs.readFileSync(REPLIES_FILE, 'utf8')); return Array.isArray(a) ? a : []; } catch { return []; }
}
function saveReplies(list) {
  fs.writeFileSync(REPLIES_FILE, JSON.stringify(list, null, 2));
}
// Queue a template reply for `to`, due after the delay. If the same person
// already has the same kind pending, move it to the latest message's time
// (so repeated messages don't pile up into several replies).
function queueReply(to, kind, via) {
  const list = loadReplies();
  const sendAt = Date.now() + REPLY_DELAY_MS;
  const existing = list.find((r) => r.to === to && r.kind === kind);
  if (existing) { existing.sendAt = sendAt; existing.via = via; }
  else list.push({ to, kind, via, sendAt });
  saveReplies(list);
  log({ event: 'reply_queued', to, kind, via, sendAt: new Date(sendAt).toISOString(), delayHours: REPLY_DELAY_MS / 3600000 });
}
// Queue the clarification LIST the same way. The list content is fixed
// (CLARIFY_ROWS), so no text is stored — only the kind and reason.
function queueClarify(to, reason) {
  const list = loadReplies();
  const sendAt = Date.now() + REPLY_DELAY_MS;
  const existing = list.find((r) => r.to === to && r.kind === 'clarify');
  if (existing) { existing.sendAt = sendAt; }
  else list.push({ to, kind: 'clarify', reason, sendAt });
  saveReplies(list);
  log({ event: 'clarify_queued', to, sendAt: new Date(sendAt).toISOString(), delayHours: REPLY_DELAY_MS / 3600000 });
}
// Send every reply whose time has come. Runs on a timer (see bottom).
async function processDueReplies() {
  const list = loadReplies();
  const now = Date.now();
  const due = list.filter((r) => r.sendAt <= now);
  if (!due.length) return;
  const remaining = list.filter((r) => r.sendAt > now);
  saveReplies(remaining);
  for (const r of due) {
    try {
      if (r.kind === 'clarify') {
        // Clarification goes out as an interactive LIST, not plain text.
        if (DRY_RUN) log({ event: 'dry_run_send_list', to: r.to, image: TEMPLATES.clarify, body: CLARIFY_BODY, rows: CLARIFY_ROWS.map((x) => x.id), reason: r.reason });
        else {
          const id = await sendClarifyList(r.to);
          log({ event: 'clarify_sent', to: r.to, messageId: id, reason: r.reason, list: true });
        }
      } else if (r.kind === 'slot') {
        // Slot: a BUTTON reply (cta_url), not plain text (Sujitha, 2026-11-25).
        if (DRY_RUN) log({ event: 'dry_run_send_slot_button', to: r.to, body: SLOT_BODY, button: SLOT_BUTTON_LABEL, url: SLOT_LINK });
        else {
          const id = await sendSlotButton(r.to);
          log({ event: 'slot_button_sent', to: r.to, messageId: id, via: r.via });
        }
      } else if (r.kind === 'zoom') {
        // Zoom: template image FIRST, then the Zoom link + passcode as TEXT
        // below it (the passcode must stay visible as text, Sujitha 2026-11-25).
        if (DRY_RUN) log({ event: 'dry_run_send_zoom', to: r.to, image: TEMPLATES.zoom, text: ZOOM_TEXT });
        else {
          const id = await sendZoomReply(r.to);
          log({ event: 'zoom_reply_sent', to: r.to, messageId: id, via: r.via });
        }
      } else if (TEXT_REPLY_KINDS[r.kind]) {
        // plain TEXT reply (link), not a template image.
        if (DRY_RUN) log({ event: 'dry_run_send_text', to: r.to, kind: r.kind, text: TEXT_REPLY_KINDS[r.kind] });
        else {
          const id = await sendText(r.to, TEXT_REPLY_KINDS[r.kind]);
          log({ event: 'text_reply_sent', to: r.to, kind: r.kind, messageId: id, via: r.via });
        }
      } else {
        await replyWithTemplate(r.to, r.kind, r.via);
      }
    } catch (e) {
      log({ event: 'queued_reply_error', to: r.to, kind: r.kind, error: String(e).slice(0, 300) });
    }
  }
}

// ---- excluded senders (never auto-replied) ----
// Some people only FORWARD other members' offering screenshots in bulk
// (e.g. the sister who collects Google Pay receipts and sends 5-6 at a
// time) — they are not offering themselves, so they must get NO reply.
// List their WhatsApp numbers (wa_id, country code, no + or spaces) in
// excluded.json (an array, e.g. ["919876543210"]) and/or in the
// EXCLUDED_NUMBERS env var (comma-separated). Sujitha, 2026-11-21.
const EXCLUDED_FILE = path.join(__dirname, 'excluded.json');
function loadExcluded() {
  const set = new Set();
  try {
    const arr = JSON.parse(fs.readFileSync(EXCLUDED_FILE, 'utf8'));
    if (Array.isArray(arr)) for (const n of arr) set.add(String(n).replace(/\D/g, ''));
  } catch { /* no file yet — fine */ }
  for (const n of (process.env.EXCLUDED_NUMBERS || '').split(',')) {
    const d = n.replace(/\D/g, '');
    if (d) set.add(d);
  }
  return set;
}

// ---- fully excluded senders (NO reply to ANY message) ----
// A second, stricter list (Sujitha, 2026-11-22): some senders get NO
// auto-reply at all, whatever they send — text, voice, photo, anything.
// Their numbers go in excluded-full.json (same wa_id format) and/or in
// the EXCLUDED_FULL_NUMBERS env var (comma-separated). Unlike the
// screenshot-only list above, this is checked at the top of
// handleMessage, before any classification or transcription happens.
const EXCLUDED_FULL_FILE = path.join(__dirname, 'excluded-full.json');
function loadExcludedFull() {
  const set = new Set();
  try {
    const arr = JSON.parse(fs.readFileSync(EXCLUDED_FULL_FILE, 'utf8'));
    if (Array.isArray(arr)) for (const n of arr) set.add(String(n).replace(/\D/g, ''));
  } catch { /* no file yet — fine */ }
  for (const n of (process.env.EXCLUDED_FULL_NUMBERS || '').split(',')) {
    const d = n.replace(/\D/g, '');
    if (d) set.add(d);
  }
  return set;
}
function loadPending() {
  try { return JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8')); } catch { return {}; }
}
function savePending(p) {
  fs.writeFileSync(PENDING_FILE, JSON.stringify(p, null, 2));
}

// ---- Meta Graph API helpers ----
const GRAPH = 'https://graph.facebook.com/v20.0';

async function graphJson(url, options) {
  const res = await fetch(url, options);
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text }; }
  if (!res.ok) throw new Error(`Meta ${res.status}: ${text.slice(0, 300)}`);
  return body;
}

async function uploadImage(imagePath) {
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('file', new Blob([fs.readFileSync(imagePath)], { type: 'image/jpeg' }), path.basename(imagePath));
  const body = await graphJson(
    `${GRAPH}/${PHONE_NUMBER_ID}/media`,
    { method: 'POST', headers: { Authorization: `Bearer ${ACCESS_TOKEN}` }, body: form }
  );
  return body.id; // media id
}

async function sendImage(to, imagePath, caption) {
  const mediaId = await uploadImage(imagePath);
  const image = { id: mediaId };
  if (caption) image.caption = caption;
  const body = await graphJson(
    `${GRAPH}/${PHONE_NUMBER_ID}/messages`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'image',
        image,
      }),
    }
  );
  return body.messages && body.messages[0] ? body.messages[0].id : JSON.stringify(body);
}

async function sendText(to, text) {
  const body = await graphJson(
    `${GRAPH}/${PHONE_NUMBER_ID}/messages`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'text',
        text: { preview_url: false, body: text },
      }),
    }
  );
  return body.messages && body.messages[0] ? body.messages[0].id : JSON.stringify(body);
}

// ---- audio download + transcription ----
async function downloadMedia(mediaId) {
  const meta = await graphJson(`${GRAPH}/${mediaId}`, {
    headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
  });
  const url = meta.url;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${ACCESS_TOKEN}` } });
  if (!res.ok) throw new Error(`media download ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const ext = (meta.mime_type || 'audio/ogg').split('/')[1].replace('opus', 'ogg');
  const file = path.join('/tmp', `wa-audio-${mediaId}.${ext}`);
  fs.writeFileSync(file, buf);
  return file;
}

function transcribeAudio(filePath, model, language, prompt) {
  return new Promise((resolve) => {
    const py = path.join(__dirname, 'venv', 'bin', 'python');
    const args = [path.join(__dirname, 'transcribe.py'), filePath, model || WHISPER_MODEL];
    if (language) args.push(language);
    if (prompt) args.push(prompt);
    execFile(py, args,
      { timeout: 240000, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err) { log({ event: 'transcribe_error', error: String(err).slice(0, 300) }); return resolve(''); }
        resolve((stdout || '').trim());
      });
  });
}

// Persistent tiny-whisper worker for attendance name typing: model
// loads once at boot (prewarm), so a sister's name request does not
// pay model download/load on Render's small CPU (that timed out at
// 240s live, 2026-12-29). Requests queue one at a time.
let attWorker = null, attWorkerReady = false, attWorkerQueue = [], attWorkerBusy = false, attWorkerBuf = '';
function ensureAttWorker() {
  if (attWorker) return;
  const py = path.join(__dirname, 'venv', 'bin', 'python');
  try {
    attWorker = spawn(py, [path.join(__dirname, 'transcribe_worker.py')], { stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) { attWorker = null; return; }
  attWorker.stdout.on('data', (d) => {
    attWorkerBuf += d.toString();
    let i;
    while ((i = attWorkerBuf.indexOf('\n')) >= 0) {
      const line = attWorkerBuf.slice(0, i); attWorkerBuf = attWorkerBuf.slice(i + 1);
      let msg = {}; try { msg = JSON.parse(line); } catch { /* ignore */ }
      if (msg.ready) { attWorkerReady = true; log({ event: 'att_worker_ready' }); pumpAttWorker(); continue; }
      const job = attWorkerQueue.shift();
      attWorkerBusy = false;
      if (job) { clearTimeout(job.timer); job.resolve(String(msg.text || '').trim()); }
      pumpAttWorker();
    }
  });
  attWorker.stderr.on('data', (d) => log({ event: 'att_worker_stderr', error: String(d).slice(0, 200) }));
  attWorker.on('exit', () => { attWorker = null; attWorkerReady = false; attWorkerBusy = false;
    while (attWorkerQueue.length) { const j = attWorkerQueue.shift(); clearTimeout(j.timer); j.resolve(''); } });
}
function pumpAttWorker() {
  if (!attWorker || !attWorkerReady || attWorkerBusy || !attWorkerQueue.length) return;
  attWorkerBusy = true;
  const job = attWorkerQueue[0];
  try { attWorker.stdin.write(JSON.stringify({ file: job.file, language: 'ta', prompt: job.prompt }) + '\n'); }
  catch { attWorkerQueue.shift(); attWorkerBusy = false; clearTimeout(job.timer); job.resolve(''); }
}
function transcribeNameWorker(file, prompt) {
  return new Promise((resolve) => {
    ensureAttWorker();
    const job = { file, prompt, resolve, timer: null };
    job.timer = setTimeout(() => {
      const i = attWorkerQueue.indexOf(job);
      if (i >= 0) attWorkerQueue.splice(i, 1);
      resolve('');
    }, 180000);
    attWorkerQueue.push(job);
    pumpAttWorker();
  });
}
ensureAttWorker();

// Payment check for the OCR text read out of a photo (tesseract).
// A screenshot counts as a Google Pay receipt ONLY if the OCR text
// shows the Google Pay app name (Sujitha, 2026-11-26: only a "gpay
// screenshot" triggers the offering template).
//
// BUG FIX (Sujitha, 2026-11-26): the old list had bare 'sent', 'rs',
// 'paid', 'success', 'receipt', 'amount'. ANY WhatsApp screenshot has
// those words — e.g. the system line "New messages will disappear ...
// after they're sent" — so a random screenshot (status views, a chat,
// anything) was misread as a Google Pay receipt and got the offering
// thanks template, even when the person asked something completely
// different (a song question). PhonePe / Paytm / other screenshots and
// random photos get NO reply now.
const PAYMENT_APP_WORDS = [
  'google pay', 'gpay',
];
function looksLikePaymentReceipt(ocrText) {
  const t = (ocrText || '').toLowerCase();
  return PAYMENT_APP_WORDS.some((w) => t.includes(w));
}
// Read the text out of an image (tesseract OCR) and say whether it looks
// like a payment receipt. Returns '' on any failure (treated as not a receipt).
function ocrImage(filePath) {
  return new Promise((resolve) => {
    execFile('tesseract', [filePath, 'stdout', '--psm', '6'],
      { timeout: 60000, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err) { log({ event: 'ocr_error', error: String(err).slice(0, 200) }); return resolve(''); }
        resolve((stdout || '').trim());
      });
  });
}

// Joining reply as ONE interactive message: the welcome image on top and a
// real "Ekkala Thoni Link" BUTTON below it. Tapping the button opens the
// group invite link, so the member joins the group. This is a free-form
// interactive (cta_url) message — it needs NO template approval, it works
// inside the 24-hour window after the member messaged first.
async function sendJoiningButton(to) {
  const mediaId = await uploadImage(TEMPLATES.joining);
  const body = await graphJson(
    `${GRAPH}/${PHONE_NUMBER_ID}/messages`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'interactive',
        interactive: {
          type: 'cta_url',
          header: { type: 'image', image: { id: mediaId } },
          body: { text: JOINING_BODY },
          action: {
            name: 'cta_url',
            parameters: { display_text: JOINING_BUTTON_LABEL, url: JOINING_LINK },
          },
        },
      }),
    }
  );
  return body.messages && body.messages[0] ? body.messages[0].id : JSON.stringify(body);
}

// Send the clarification as an interactive LIST message with the pink
// clarification template image on top. The member taps the
// "தேர்வு (select one)" button, sees the 7 options, and taps one —
// no typing needed. This is a free-form interactive message, so it works
// inside the 24-hour window after the member messaged first.
async function sendClarifyList(to) {
  const mediaId = await uploadImage(TEMPLATES.clarify);
  const body = await graphJson(
    `${GRAPH}/${PHONE_NUMBER_ID}/messages`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'interactive',
        interactive: {
          type: 'list',
          header: { type: 'image', image: { id: mediaId } },
          body: { text: CLARIFY_BODY },
          action: {
            button: CLARIFY_BUTTON,
            sections: [{ title: 'தேர்வு', rows: CLARIFY_ROWS }],
          },
        },
      }),
    }
  );
  return body.messages && body.messages[0] ? body.messages[0].id : JSON.stringify(body);
}

// Slot reply as ONE interactive message: the slot image on top, body text,
// and a real BUTTON below it. Tapping the button opens the slot website,
// so the member books a slot.
// This is a free-form interactive (cta_url) message — it needs NO template
// approval, it works inside the 24-hour window after the member messaged first.
async function sendSlotButton(to) {
  const mediaId = await uploadImage(TEMPLATES.slot);
  const body = await graphJson(
    `${GRAPH}/${PHONE_NUMBER_ID}/messages`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'interactive',
        interactive: {
          type: 'cta_url',
          header: { type: 'image', image: { id: mediaId } },
          body: { text: SLOT_BODY },
          action: {
            name: 'cta_url',
            parameters: { display_text: SLOT_BUTTON_LABEL, url: SLOT_LINK },
          },
        },
      }),
    }
  );
  return body.messages && body.messages[0] ? body.messages[0].id : JSON.stringify(body);
}

// Zoom reply: template image FIRST, then the Zoom link + passcode as TEXT.
// The passcode must stay visible as text, so it is NOT inside the image.
// If the image is missing, fall back to the text alone.
async function sendZoomReply(to) {
  if (!fs.existsSync(TEMPLATES.zoom)) {
    log({ event: 'template_missing', kind: 'zoom', imagePath: TEMPLATES.zoom });
    return await sendText(to, ZOOM_TEXT);
  }
  const imageId = await sendImage(to, TEMPLATES.zoom);
  const textId = await sendText(to, ZOOM_TEXT);
  return textId || imageId;
}

// ---- message handling ----
async function replyWithTemplate(to, kind, via) {
  const imagePath = TEMPLATES[kind];
  if (!fs.existsSync(imagePath)) {
    log({ event: 'template_missing', kind, imagePath });
    return { sent: false, reason: 'template image missing: ' + imagePath };
  }
  if (DRY_RUN) {
    log({ event: 'dry_run_send', to, kind, imagePath, via });
    return { sent: false, dryRun: true, kind };
  }
  if (kind === 'joining') {
    // Try the button message first. If it fails for any reason, fall back
    // to the image + link caption, so the member still gets the reply.
    try {
      const messageId = await sendJoiningButton(to);
      log({ event: 'reply_sent', to, kind, imagePath, messageId, via, button: true });
      return { sent: true, kind, messageId };
    } catch (err) {
      log({ event: 'joining_button_failed', to, error: String(err).slice(0, 300) });
    }
  }
  // Prayer / offering, or joining fallback: image (+ link caption for joining).
  const caption = kind === 'joining' ? JOINING_TEXT : undefined;
  const messageId = await sendImage(to, imagePath, caption);
  log({ event: 'reply_sent', to, kind, imagePath, messageId, via, caption: !!caption });
  return { sent: true, kind, messageId };
}

async function handleMessage(msg) {
  const from = msg.from; // sender wa_id
  const messageId = msg.id;
  const type = msg.type;

  // FULL exclusion (Sujitha, 2026-11-22): numbers on this list get NO
  // reply to ANY message — text, voice, photo, anything. Checked first,
  // before any classification, transcription or OCR.
  if (loadExcludedFull().has(String(from).replace(/\D/g, ''))) {
    log({ event: 'excluded_full_sender', from, messageId, type, note: 'fully excluded — no reply to any message' });
    return;
  }

  // The screenshot-only excluded senders are handled in the image branch
  // below — NOT here. A sister on that list still gets normal replies for
  // prayer requests, joining and her own offering texts; only the bulk
  // forwarded Google Pay receipt screenshots get no reply.

  // Interactive list reply: the member tapped an option in the
  // clarification LIST. The row id comes back (list_reply.id) — map it
  // to the reply kind and queue it. No typing or classification needed.
  if (type === 'interactive') {
    const inter = msg.interactive || {};
    const reply = inter.list_reply || inter.button_reply || {};
    const rowId = reply.id || '';
    const kind = CLARIFY_ID_TO_KIND[rowId];
    if (!kind) {
      log({ event: 'interactive_unknown', from, messageId, rowId, title: reply.title || '' });
      return;
    }
    const pending = loadPending();
    if (pending[from]) { delete pending[from]; savePending(pending); }
    if (kind === 'joining' && !fs.existsSync(TEMPLATES.joining)) {
      log({ event: 'joining_no_template', from, messageId, note: 'member tapped joining in the list but no joining template file yet' });
      return;
    }
    log({ event: 'incoming', from, messageId, source: 'clarification list tap', text: rowId });
    queueReply(from, kind, 'clarification-list tap: ' + rowId);
    return;
  }

  let text = '';
  let source = type;

  if (type === 'text') {
    text = (msg.text && msg.text.body) || '';
  } else if (type === 'audio') {
    if (DRY_RUN) {
      text = '';
      source = 'audio (dry-run: no download without credentials)';
      log({ event: 'audio_dry_run', from, messageId, mediaId: msg.audio && msg.audio.id });
    } else {
      try {
        const file = await downloadMedia(msg.audio.id);
        text = await transcribeAudio(file);
        source = 'audio -> transcribed';
        try { fs.unlinkSync(file); } catch { /* ignore */ }
      } catch (e) {
        log({ event: 'audio_error', from, messageId, error: String(e).slice(0, 300) });
        text = '';
      }
    }
  } else if (type === 'image') {
    // Photo message. A Google Pay receipt screenshot = offering proof
    // (Sujitha, 2026-11-21) and gets the offering template. A random photo
    // (a friend's photo, a snapshot, anything shared) gets NO reply.
    // How we tell them apart: if the image has a caption, classify it;
    // otherwise read the image with OCR and look for the Google Pay app
    // name only (Sujitha, 2026-11-26 — "gpay screenshot" only). No
    // Google Pay name = random photo, no reply.
    //
    // EXCEPTION — bulk forwarders (Sujitha, 2026-11-21): the sister who
    // collects OTHER members' Google Pay receipts and forwards 5-6 at a
    // time is on the excluded list. Her SCREENSHOTS get NO reply at all.
    // But if the same sister sends a prayer request, a joining request or
    // her own offering text/voice, she DOES get the normal template.
    if (loadExcluded().has(String(from).replace(/\D/g, ''))) {
      log({ event: 'excluded_sender', from, messageId, type, note: 'bulk screenshot forwarder — screenshots get no reply' });
      return;
    }
    const caption = (msg.image && msg.image.caption) || '';
    if (caption.trim()) {
      text = caption;
      source = 'image caption';
    } else if (DRY_RUN) {
      // No credentials: can't download the image to OCR it. Log it and
      // treat it as offering (the common case) so dry-run tests still flow.
      log({ event: 'incoming', from, messageId, source: 'image (no caption, dry-run) -> offering', text: '' });
      queueReply(from, 'offering', 'google-pay receipt screenshot (dry-run)');
      return;
    } else {
      try {
        const file = await downloadMedia(msg.image.id);
        const ocrText = await ocrImage(file);
        try { fs.unlinkSync(file); } catch { /* ignore */ }
        if (looksLikePaymentReceipt(ocrText)) {
          log({ event: 'incoming', from, messageId, source: 'image OCR -> payment receipt -> offering', text: ocrText.slice(0, 200) });
          queueReply(from, 'offering', 'google-pay receipt screenshot');
        } else {
          log({ event: 'image_ignored', from, messageId, reason: 'no payment words in OCR text — random photo, no reply', ocrText: ocrText.slice(0, 200) });
        }
      } catch (e) {
        log({ event: 'image_error', from, messageId, error: String(e).slice(0, 300) });
      }
      return;
    }
  } else {
    log({ event: 'ignored_type', from, messageId, type });
    return;
  }

  log({ event: 'incoming', from, messageId, source, text: text.slice(0, 500) });

  const pending = loadPending();
  const result = classify(text);

  // Answer to the clarification question takes priority.
  // 1 prayer, 2 offering, 3 joining, 4 prayer meeting (Zoom link),
  // 5 slot booking (slot website link).
  if ((result.kind === 'choice-1' || result.kind === 'choice-2' || result.kind === 'choice-3' || result.kind === 'choice-4' || result.kind === 'choice-5') && pending[from]) {
    const kind = result.kind === 'choice-1' ? 'prayer'
      : result.kind === 'choice-2' ? 'offering'
      : result.kind === 'choice-3' ? 'joining'
      : result.kind === 'choice-4' ? 'zoom' : 'slot';
    delete pending[from];
    savePending(pending);
    if (kind === 'joining' && !fs.existsSync(TEMPLATES.joining)) {
      log({ event: 'joining_no_template', from, messageId, note: 'member answered 3 but no joining template file yet' });
      return;
    }
    queueReply(from, kind, 'clarification-answer');
    return;
  }

  if (result.kind === 'prayer' || result.kind === 'offering' || result.kind === 'joining' || result.kind === 'zoom' || result.kind === 'slot') {
    if (pending[from]) { delete pending[from]; savePending(pending); }
    if (result.kind === 'joining' && !fs.existsSync(TEMPLATES.joining)) {
      // Template not sent yet — log prominently, do NOT send a wrong image
      // and do NOT invent welcome wording. Sujitha replies manually.
      log({ event: 'joining_no_template', from, messageId, text: text.slice(0, 200), reason: result.reason });
      return;
    }
    queueReply(from, result.kind, result.reason);
    return;
  }

  // Done report (Sujitha, 2026-11-30): "Bible reading done" / "Prayer
  // done" / "Memory verse done" / "Bible reading and prayer done" get
  // NO automatic reply at all — not a template, not the clarification
  // list. Just log it; Sujitha sees the report herself.
  if (result.kind === 'done') {
    log({ event: 'done_no_reply', from, messageId, text: text.slice(0, 200), reason: result.reason });
    return;
  }

  // Unclear (including empty transcription): ask which one it is.
  pending[from] = { askedAt: new Date().toISOString(), text: text.slice(0, 200) };
  savePending(pending);
  queueClarify(from, result.reason);
}

// ---- HTTP server ----
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/webhook') {
    // Meta verification: hub.mode=subscribe & hub.verify_token & hub.challenge
    const mode = url.searchParams.get('hub.mode');
    const token = url.searchParams.get('hub.verify_token');
    const challenge = url.searchParams.get('hub.challenge');
    if (mode === 'subscribe' && token === VERIFY_TOKEN) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(challenge || '');
    } else {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('verify token mismatch');
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/webhook') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      // Ack fast (Meta wants <20s); process in the background.
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('EVENT_RECEIVED');
      let payload;
      try { payload = JSON.parse(body); } catch { return; }
      const entries = payload.entry || [];
      for (const entry of entries) {
        for (const change of entry.changes || []) {
          const value = change.value || {};
          for (const msg of value.messages || []) {
            handleMessage(msg).catch((e) =>
              log({ event: 'handle_error', from: msg.from, error: String(e).slice(0, 300) }));
          }
        }
      }
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      dryRun: DRY_RUN,
      replyDelayHours: REPLY_DELAY_MS / 3600000,
      pendingReplies: loadReplies().length,
      templates: {
        prayer: fs.existsSync(TEMPLATES.prayer),
        offering: fs.existsSync(TEMPLATES.offering),
        joining: fs.existsSync(TEMPLATES.joining),
      },
      verifyTokenSet: VERIFY_TOKEN !== 'ekkala-thoni-verify',
      credentialsPresent: Boolean(PHONE_NUMBER_ID && ACCESS_TOKEN),
      prayerDone: publicState(loadPrayerDone()),
    }));
    return;
  }

  // Ekkala Thoni-name page links (Sujitha 2026-12-19): serve the
  // ministry pages from this Render host so the shared link shows
  // ekkala-thoni-whatsapp-reply, never her personal GitHub name.
  // Page content still lives on GitHub Pages (daily updates push
  // there); this route fetches and re-serves it, rewriting inner
  // GitHub links back to this host. Old GitHub links keep working.
  if (req.method === 'GET' && (/^\/(daily-audio|nation-audio|jv-audio|help-audio)\/[A-Za-z0-9_-]+\.mp3$/.test(url.pathname) || /^\/daily-cards\/[A-Za-z0-9_-]+\.jpg$/.test(url.pathname) || /^\/[A-Za-z0-9_-]+\.(html|png|jpg|jpeg|gif|webp|svg)$/.test(url.pathname) || url.pathname === '/daily' || url.pathname === '/worship' || url.pathname === '/nation' || url.pathname === '/nation-done' || url.pathname === '/links' || url.pathname === '/attendance' || url.pathname === '/night-chain' || url.pathname === '/main' || url.pathname === '/help' || url.pathname === '/zoom')) {
    const page = url.pathname === '/daily' ? 'daily-verse.html'
      : url.pathname === '/worship' ? 'worship-songs-v4.html'
      : url.pathname === '/nation' ? 'nation-points-ekkala.html'
      : url.pathname === '/nation-done' ? 'nation-done-ekkala.html'
      : url.pathname === '/links' ? 'links.html'
      : url.pathname === '/attendance' ? 'attendance.html'
      : url.pathname === '/night-chain' ? 'night-chain.html'
      : url.pathname === '/main' ? 'main.html'
      : url.pathname === '/help' ? 'help.html'
      : url.pathname === '/zoom' ? 'zoom-prayer-schedule.html'
      : url.pathname.slice(1);
    fetch('https://sujithasamuel30.github.io/ekkala-thoni-whatsapp-reply/' + page)
      .then(async (r) => {
        if (!r.ok) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Page illa'); return; }
        if (!page.endsWith('.html')) {
          const buf = Buffer.from(await r.arrayBuffer());
          res.writeHead(200, { 'Content-Type': r.headers.get('content-type') || 'application/octet-stream', 'Cache-Control': 'public, max-age=86400' });
          res.end(buf); return;
        }
        let html = await r.text();
        html = html.split('https://sujithasamuel30.github.io/ekkala-thoni-whatsapp-reply/')
          .join('https://ekkala-thoni-whatsapp-reply.onrender.com/');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(html);
      })
      .catch(() => { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Konjam wait panni thirumba touch pannunga'); });
    return;
  }

  // Prayer Done shared lists (Jeba Veerargal, Sujitha 2026-12-04).
  // GET returns today's lists {date, prayer, nation, names}; POST
  // {name, type} toggles one name in one list (type "prayer" = Chain
  // Prayer, default; "nation" = Nation Prayer Done, Mondays only).
  // A name not in the fixed 23 is added to the permanent custom "names"
  // list (shared by both pages, never cleared) and then toggled done.
  // POST {name, type, typed:true} (typed in the input, not a name-button
  // tap) puts a newly-done name at the TOP of the done list.
  // POST {name, type, join:true} (the "Join" box, Sujitha 2026-12-05)
  // adds a new member's name to the permanent custom list WITHOUT
  // marking it done for today; a name already in the list comes back
  // as already:true and is not duplicated.
  // POST {name, type, join:true} ("Join" box for new members, Sujitha
  // 2026-12-05) adds the name to the permanent custom list WITHOUT
  // marking it done for today; response adds {joined: "added"|"exists",
  // joinedName}. A name already in the list is never duplicated.
  // POST {clear:true} empties the day's list(s) (add type to clear one
  // list only); clearing never removes custom names.
  // CORS is open (*) because the page is hosted on GitHub Pages
  // (a different origin).
  if (url.pathname === '/api/prayer-done') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(publicState(loadPrayerDone())));
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; if (body.length > 10000) req.destroy(); });
      req.on('end', () => {
        let state = loadPrayerDone();
        let payload = {};
        try { payload = JSON.parse(body || '{}'); } catch { /* bad json */ }
        const type = payload.type === 'nation' ? 'nation' : 'prayer';
        let canonName = null;
        if (payload.clear === true) {
          if (payload.type === 'prayer' || payload.type === 'nation') { state[type] = []; state[type + 'Times'] = {}; }
          else state = { date: prayerDayStr(), nationWeek: nationWeekStr(), prayer: [], nation: [], prayerTimes: {}, nationTimes: {}, names: state.names || [], nationNames: state.nationNames || [], week: state.week || {}, nationMonth: state.nationMonth, history: state.history || {} };
        } else if (typeof payload.name === 'string') {
          const raw = cleanName(payload.name);
          if (!raw || raw.length > MAX_NAME_LEN) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'name required' }));
            return;
          }
          // Custom names are SEPARATE per page (Sujitha, 2026-12-11):
          // a name added in Nation Prayer stays in Nation only and
          // never shows in Chain Prayer, and vice versa. English-typed
          // names of known members resolve to the Tamil name via
          // NAME_ALIASES, so one person never gets a second box.
          const customList = type === 'nation' ? state.nationNames : state.names;
          // Join-only (Sujitha, 2026-12-05): a new member joining the
          // group types their name and taps Join. Add it to this page's
          // permanent custom list (stays a tappable option) WITHOUT
          // marking it done for today — joining is not praying. A name
          // already known (fixed, alias, or custom) is reported back
          // with its Tamil spelling, not duplicated.
          if (payload.join === true) {
            let name = canonicalName(raw, customList);
            if (name) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ...publicState(state), joined: false, already: true, name }));
              return;
            }
            name = withSis(raw);
            customList.push(name);
            if (customList.length > MAX_CUSTOM_NAMES) customList.splice(0, customList.length - MAX_CUSTOM_NAMES);
            savePrayerDone(state);
            log({ event: 'prayer_join', date: state.date, name, type, names: state.names.length, nationNames: state.nationNames.length });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ...publicState(state), joined: true, name }));
            return;
          }
          // Known name (fixed, alias, or this page's custom) → use its
          // Tamil spelling. New name → add it to this page's permanent
          // custom list first, then mark it done for today.
          let name = canonicalName(raw, customList);
          if (!name) {
            name = withSis(raw);
            customList.push(name);
            if (customList.length > MAX_CUSTOM_NAMES) customList.splice(0, customList.length - MAX_CUSTOM_NAMES);
          }
          canonName = name;
          const list = state[type];
          const i = list.findIndex((n) => normName(n) === normName(name) || canonicalName(n, customList) === name);
          // Typed name / restore ensure (Sujitha, 2026-12-11): marking
          // done is idempotent — if this person is already done (Tamil
          // box tapped, or English name typed), leave the mark and say
          // so; never toggle it off, never duplicate it.
          // Nation green lock (Sujitha, 2026-12-30): Nation Done green
          // never toggles off, Daily style. A repeat POST for a done
          // Nation name is alreadyDone, mark stays. Chain unchanged.
          if (i >= 0) { // Chain+Nation green lock 2026-12-30: repeat POST = alreadyDone, never toggle off
            list[i] = name; // normalise any English form to Tamil
            state[type + 'Times'] = state[type + 'Times'] || {};
            if (typeof payload.time === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(payload.time)) state[type + 'Times'][normName(name)] = payload.time;
            state.week = state.week || {};
            state.week[state.date] = state.prayer.slice();
            if (state.nationMonth && state.nationWeek <= indiaDateStr()) {
              state.nationMonth.weeks[state.nationWeek] = state.nation.slice();
            }
            savePrayerDone(state);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ...publicState(state), alreadyDone: true, name }));
            return;
          }
          state[type + 'Times'] = state[type + 'Times'] || {};
          if (i >= 0 && payload.ensure !== true) { list.splice(i, 1); delete state[type + 'Times'][normName(name)]; }
          else if (i < 0) {
            // Typed name: newest done goes to the TOP of the done list.
            if (payload.typed === true) list.unshift(name); else list.push(name);
            const _gt = (typeof payload.time === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(payload.time)) ? payload.time : null;
            if (_gt) state[type + 'Times'][normName(name)] = _gt;
            else if (payload.ensure !== true) state[type + 'Times'][normName(name)] = indiaTimeStr();
          }
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'name or clear required' }));
          return;
        }
        // Keep this week's record in sync: today's Chain Prayer list is
        // today's entry, so the Mon–Fri perfect list stays correct.
        // (A nation-only toggle leaves the prayer list unchanged, so
        // this is a no-op for it.)
        state.week = state.week || {};
        state.week[state.date] = state.prayer.slice();
        // Monthly record: this Nation week's set is the live list
        // (re-synced after the toggle, so the monthly box is current).
        if (state.nationMonth && state.nationWeek <= indiaDateStr()) {
          state.nationMonth.weeks[state.nationWeek] = state.nation.slice();
        }
        savePrayerDone(state);
        log({ event: 'prayer_done', date: state.date, prayer: state.prayer.length, nation: state.nation.length, names: state.names.length, nationNames: state.nationNames.length });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(canonName ? { ...publicState(state), name: canonName } : publicState(state)));
      });
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'method not allowed' }));
    return;
  }

  // Delete a TYPED name (Sujitha, 2026-12-05): a member typed a wrong
  // name (e.g. "Aaa") and wants it gone. Long-press the name button on
  // any Prayer Done page → confirm → DELETE here.
  // DELETE /api/prayer-done/names/<url-encoded name>
  // Only names in the permanent custom "names" list can be deleted.
  // A fixed name (in PRAYER_DONE_NAMES) is never deleted — 400.
  // Unknown name — 404. On success the name is removed from names,
  // from today's prayer/nation lists, and from every week entry, so it
  // also leaves the Mon–Fri perfect list. Returns the public state so
  // the page re-renders in one round trip.
  // CORS is open (*) because the pages are hosted on GitHub Pages.
  if (url.pathname.startsWith('/api/prayer-done/names/')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method !== 'DELETE') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
      return;
    }
    var rawName = url.pathname.slice('/api/prayer-done/names/'.length);
    var decoded = '';
    try { decoded = decodeURIComponent(rawName); } catch (e) { decoded = ''; }
    var target = cleanName(decoded);
    if (!target || target.length > MAX_NAME_LEN || /[/\\]/.test(target)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'invalid name' }));
      return;
    }
    // Fixed names can never be deleted from the page.
    if (PRAYER_DONE_NAMES.some(function (n) { return normName(n) === normName(target); })) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'fixed name cannot be deleted' }));
      return;
    }
    var st = loadPrayerDone();
    var canon = canonicalName(target, st.names.concat(st.nationNames));
    if (!canon) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'name not found' }));
      return;
    }
    // An English alias of a fixed member resolves to the fixed Tamil
    // name — fixed names can never be deleted.
    if (PRAYER_DONE_NAMES.some(function (n) { return normName(n) === normName(canon); })) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'fixed name cannot be deleted' }));
      return;
    }
    var k = normName(canon);
    st.names = st.names.filter(function (n) { return normName(n) !== k; });
    st.nationNames = st.nationNames.filter(function (n) { return normName(n) !== k; });
    st.prayer = st.prayer.filter(function (n) { return normName(n) !== k; });
    if (st.prayerTimes) delete st.prayerTimes[k];
    if (st.nationTimes) delete st.nationTimes[k];
    st.nation = st.nation.filter(function (n) { return normName(n) !== k; });
    if (st.nationMonth && typeof st.nationMonth.weeks === 'object') {
      Object.keys(st.nationMonth.weeks).forEach(function (w) {
        if (Array.isArray(st.nationMonth.weeks[w])) st.nationMonth.weeks[w] = st.nationMonth.weeks[w].filter(function (n) { return normName(n) !== k; });
      });
    }
    if (st.week && typeof st.week === 'object') {
      Object.keys(st.week).forEach(function (d) {
        if (Array.isArray(st.week[d])) st.week[d] = st.week[d].filter(function (n) { return normName(n) !== k; });
      });
    }
    if (st.history && typeof st.history === 'object') {
      Object.keys(st.history).forEach(function (d) {
        if (Array.isArray(st.history[d])) st.history[d] = st.history[d].filter(function (n) { return normName(n) !== k; });
      });
    }
    st.week = st.week || {};
    st.week[st.date] = st.prayer.slice();
    savePrayerDone(st);
    log({ event: 'prayer_name_deleted', date: st.date, name: canon });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(Object.assign({ ok: true, removed: canon }, publicState(st))));
    return;
  }

  // Daily practice Done (home page): GET lists, POST {name,type}
  // type "verse" | "reading" | "prayer" toggles; ensure:true only adds.
  if (url.pathname === '/api/daily-done') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(publicDailyDone(loadDailyDone())));
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; if (body.length > 10000) req.destroy(); });
      req.on('end', () => {
        let payload = {};
        try { payload = JSON.parse(body || '{}'); } catch {}
        const type = payload.type === 'reading' ? 'reading' : payload.type === 'prayer' ? 'prayer' : payload.type === 'verse' ? 'verse' : null;
        const raw = cleanName(payload.name || '');
        if ((!type && payload.join !== true) || !raw || raw.length > MAX_NAME_LEN) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'name and type verse|reading|prayer required' }));
          return;
        }
        const group = ['1','2','3','4'].includes(String(payload.group)) ? String(payload.group) : null;
        const state = loadDailyDone();
        if (payload.join === true) {
          if (!raw || raw.length > MAX_NAME_LEN || !group) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'name and group required' })); return; }
          state.customNames = state.customNames || { '1': [], '2': [], '3': [], '4': [] };
          if (payload.removeJoin === true) { state.customNames[group] = (state.customNames[group] || []).filter((n) => normName(n) !== normName(raw)); saveDailyDone(state); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ...publicDailyDone(state), name: raw })); return; }
          const exists = isSumathiStalinName(raw) || ['1','2','3','4'].some((g) => (state.customNames[g] || []).some((n) => normName(n) === normName(raw)));
          if (!exists) state.customNames[group].push(raw);
          saveDailyDone(state);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ...publicDailyDone(state), name: raw }));
          return;
        }
        const histDate = (typeof payload.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(payload.date)) ? payload.date : null;
        if (histDate && histDate !== state.date) {
          const mon = mondayOfWeek(state.date), fri = addDays(mon, 4);
          if (histDate < mon || histDate > fri) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'date outside current Mon-Fri week' })); return; }
          let hname = dailyCanonicalName(raw, state.names);
          if (!hname) { const c = cleanName(raw).replace(/^(sis|bro)\.\s*/i, ''); hname = (group === '4' ? 'Bro. ' : 'Sis. ') + c; state.names.push(hname); }
          state.week[histDate] = state.week[histDate] || { verse: [], reading: [], prayer: [], groups: {} };
          const hd = state.week[histDate];
          if (!hd[type].some((n) => normName(n) === normName(hname))) hd[type].push(hname);
          if (group) { hd.groups = hd.groups || {}; hd.groups[normName(hname)] = group; }
          saveDailyDone(state);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ...publicDailyDone(state), name: hname }));
          return;
        }
        let name = dailyCanonicalName(raw, state.names);
        if (!name) {
          const c = cleanName(raw).replace(/^(sis|bro)\.\s*/i, '');
          name = (group === '4' ? 'Bro. ' : 'Sis. ') + c;
          state.names.push(name);
          if (state.names.length > MAX_CUSTOM_NAMES) state.names.splice(0, state.names.length - MAX_CUSTOM_NAMES);
        }
        const list = state[type];
        const i = list.findIndex((n) => normName(n) === normName(name));
        state.times = state.times || { verse: {}, reading: {}, prayer: {} };
        state.times[type] = state.times[type] || {};
        const givenTime = (typeof payload.time === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(payload.time)) ? payload.time : null;
        if (i >= 0) {
          // Daily green lock: repeat Done never toggles off.
          if (givenTime) state.times[type][normName(name)] = givenTime;
        } else { list.push(name); if (givenTime) state.times[type][normName(name)] = givenTime; else if (payload.ensure !== true) state.times[type][normName(name)] = indiaTimeStr(); }
        state.groups = state.groups || {};
        const stillIn = state.verse.concat(state.reading).concat(state.prayer || []).some((n) => normName(n) === normName(name));
        if (group && stillIn) state.groups[normName(name)] = group;
        else if (!stillIn) delete state.groups[normName(name)];
        state.week[state.date] = { verse: state.verse.slice(), reading: state.reading.slice(), prayer: (state.prayer || []).slice(), groups: { ...state.groups } };
        saveDailyDone(state);
        log({ event: 'daily_done', date: state.date, type, group, verse: state.verse.length, reading: state.reading.length, prayer: (state.prayer || []).length });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...publicDailyDone(state), name }));
      });
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'method not allowed' }));
    return;
  }

  // Voice prayer points (Sujitha, 2026-12-05): members send a NEW
  // prayer point as a voice message from the Chain Prayer Done page.
  // POST /api/voice-prayer-points — raw audio body (any audio/*
  // content type), saved as-is; returns { ok: true, id }.
  // GET /api/voice-prayer-points — list, newest first
  //   { points: [{ id, prayerDay, receivedAt, size, ext, url }] }.
  // GET /api/voice-prayer-points/<id> — streams one audio file.
  // DELETE /api/voice-prayer-points/<id> — removes the audio file and
  // its metadata entry (Sujitha's listen page). Returns { ok: true, id }.
  // CORS is open (*) because the pages are hosted on GitHub Pages.
  // Audio files live in voice-points/ on the container — ephemeral
  // on Render, same as the daily done lists (see the note above).
  const ATT_NAME_PROMPT = 'சிஸ்டர் அஜிலா, அனிட்டா, அனுசியா, ஆனந்த செல்வி, எஸ்தர், கலைவாணி, கஸ்தூரி, கிருபாவதி, கிருஷ்ண வேணி, கிளாடிஸ், சகுந்தலா, சாந்தி சுரேஷ், சுகந்தி, சுபா, செல்வகுமாரி, செல்வி கோரேஸ், ஜான்சி ஏஞ்சலின், ஜாய் தாசன், ஜாய் திலகம், ஜெய செல்வி, ஜெர்லின், ஜேனட் செல்வின், ஜோஸ்பின் ஜான், தியாக ஜோதி, தீபா, மங்களம், மல்லிகா ஜெயசிங், மிஸ்பா ஜெர்லின், ரஜுலா, ரதி சந்திரன், ருக்மணி பிரேம், ரூபி ஜேசுதாஸ், ரேச்சல், ரோஸ்லின், வசந்தா சத்யா, விஜி, ஸ்டெல்லா எஸ்தர், ஸ்வீட்டி, ஹில்சியா, ஹெலன்';
  // Attendance Voice Type fallback (Sujitha, 2026-12-29): browser
  // speech recognition failed on her phone while recording at the same
  // time, so the name never typed. The page now tries live voice
  // typing alone first (WhatsApp style); if that fails it records and
  // POSTs the audio here, we transcribe the Tamil name server-side
  // (base model — tiny mishears names) and return { ok, name } so the
  // page auto-fills the பெயர் box. No Voice Send step for the sister.
  if (url.pathname === '/api/transcribe-name') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method !== 'POST') { res.writeHead(405, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'method not allowed' })); return; }
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk) => {
      if (tooBig) return;
      size += chunk.length;
      if (size > MAX_VOICE_BYTES) {
        tooBig = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'audio too large' }));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', async () => {
      if (tooBig) return;
      const buf = Buffer.concat(chunks);
      if (!buf.length) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'empty audio' })); return; }
      const ext = voiceExt(req.headers['content-type'] || 'audio/webm');
      const file = path.join('/tmp', 'att-name-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8) + '.' + ext);
      try {
        fs.writeFileSync(file, buf);
        // tiny, not base: base OOM-killed the 512MB Render container
        // on the live test (2026-12-29). The known-names prompt helps
        // tiny spell sister names; the page fuzzy-matches to the
        // roster and the sister checks/edits before +.
        const text = await transcribeNameWorker(file, ATT_NAME_PROMPT);
        const name = String(text || '').replace(/\s+/g, ' ').trim().replace(/[.,!?।]+$/, '').replace(/^(சிஸ்டர்|சிஸ்|sister|sis\.?)\s+/i, '').trim().slice(0, 60);
        log({ event: 'transcribe_name', size: buf.length, name });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: !!name, name }));
      } catch (e) {
        log({ event: 'transcribe_name_error', error: String(e).slice(0, 200) });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, name: '' }));
      } finally {
        try { fs.unlinkSync(file); } catch { /* already gone */ }
      }
    });
    return;
  }

  if (url.pathname === '/api/voice-prayer-points' || url.pathname.startsWith('/api/voice-prayer-points/')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method === 'GET' && url.pathname === '/api/voice-prayer-points') {
      const list = loadVoicePoints().slice()
        .sort((a, b) => String(b.receivedAt || '').localeCompare(String(a.receivedAt || '')));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ points: list.map((p) => ({ id: p.id, prayerDay: p.prayerDay, receivedAt: p.receivedAt, sentAtKnown: p.sentAtKnown === true, size: p.size, ext: p.ext, kind: p.kind || 'prayer-point', name: p.name || '', group: p.group || '', url: '/api/voice-prayer-points/' + p.id })) }));
      return;
    }
    if (req.method === 'GET') {
      const id = url.pathname.split('/').pop();
      if (!/^[A-Za-z0-9_-]+$/.test(id || '')) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('bad id'); return; }
      const entry = loadVoicePoints().find((p) => p.id === id);
      if (!entry) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
      const file = path.join(VOICE_POINTS_DIR, entry.file);
      if (!fs.existsSync(file)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('audio missing'); return; }
      // ?format=mp3 — WhatsApp rejects .webm voice shares ("1 item
      // couldn't be sent", 2026-12-24), so Forward fetches an MP3
      // converted with ffmpeg (in the Render image). Cached beside
      // the original; original is served unchanged without format.
      // ?format=opus — WhatsApp voice-note style (opus in ogg, mono
      // 16kHz voip) so a shared voice shows as a voice message bubble
      // instead of an orange audio-file attachment (2026-12-24).
      if (url.searchParams.get('format') === 'opus') {
        const opus = path.join(VOICE_POINTS_DIR, entry.id + '-voice.opus');
        const sendOpus = () => {
          res.writeHead(200, { 'Content-Type': 'audio/ogg; codecs=opus', 'Content-Length': fs.statSync(opus).size, 'Content-Disposition': 'attachment; filename="voice.opus"' });
          fs.createReadStream(opus).pipe(res);
        };
        if (fs.existsSync(opus) && fs.statSync(opus).size > 0) { sendOpus(); return; }
        execFile('ffmpeg', ['-y', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-codec:a', 'libopus', '-b:a', '24k', '-application', 'voip', '-f', 'ogg', opus],
          { timeout: 60000 }, (err) => {
            if (err || !fs.existsSync(opus) || !fs.statSync(opus).size) {
              log({ event: 'voice_opus_convert_error', id, error: String(err && err.message || err).slice(0, 200) });
              if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('convert failed'); }
              return;
            }
            sendOpus();
          });
        return;
      }
      // ?format=m4a — WhatsApp-native AAC-LC. Shared MP3s played at
      // first, then tap-tap closed in WhatsApp after a delay
      // (2026-12-26). Always re-encode: Android recordings arrive as
      // opus-in-mp4 / webm, neither is a WhatsApp voice format.
      if (url.searchParams.get('format') === 'm4a') {
        const m4a = path.join(VOICE_POINTS_DIR, entry.id + '-wa.m4a');
        const sendM4a = () => {
          res.writeHead(200, { 'Content-Type': 'audio/mp4', 'Content-Length': fs.statSync(m4a).size, 'Content-Disposition': 'attachment; filename="voice.m4a"' });
          fs.createReadStream(m4a).pipe(res);
        };
        if (fs.existsSync(m4a) && fs.statSync(m4a).size > 0) { sendM4a(); return; }
        execFile('ffmpeg', ['-y', '-i', file, '-vn', '-ac', '1', '-ar', '44100', '-codec:a', 'aac', '-profile:a', 'aac_low', '-b:a', '64k', '-movflags', '+faststart', '-metadata', 'title=Memory Verse', m4a],
          { timeout: 60000 }, (err) => {
            if (err || !fs.existsSync(m4a) || !fs.statSync(m4a).size) {
              log({ event: 'voice_m4a_convert_error', id, error: String(err && err.message || err).slice(0, 200) });
              if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('convert failed'); }
              return;
            }
            sendM4a();
          });
        return;
      }
      if (url.searchParams.get('format') === 'mp3' && entry.ext !== 'mp3') {
        const mp3 = path.join(VOICE_POINTS_DIR, entry.id + '-std.mp3'); // v2 standard encode, bypass old 48k cache
        const sendMp3 = () => {
          res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': fs.statSync(mp3).size, 'Content-Disposition': 'attachment; filename="voice.mp3"' });
          fs.createReadStream(mp3).pipe(res);
        };
        if (fs.existsSync(mp3) && fs.statSync(mp3).size > 0) { sendMp3(); return; }
        execFile('ffmpeg', ['-y', '-i', file, '-vn', '-ac', '2', '-ar', '44100', '-codec:a', 'libmp3lame', '-b:a', '96k', '-id3v2_version', '3', mp3],
          { timeout: 60000 }, (err) => {
            if (err || !fs.existsSync(mp3) || !fs.statSync(mp3).size) {
              log({ event: 'voice_mp3_convert_error', id, error: String(err && err.message || err).slice(0, 200) });
              if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('convert failed'); }
              return;
            }
            sendMp3();
          });
        return;
      }
      res.writeHead(200, { 'Content-Type': voiceMime(entry.ext), 'Content-Length': fs.statSync(file).size });
      fs.createReadStream(file).pipe(res);
      return;
    }
    if (req.method === 'DELETE') {
      const id = url.pathname.split('/').pop();
      if (!/^[A-Za-z0-9_-]+$/.test(id || '')) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('bad id'); return; }
      const list = loadVoicePoints();
      const idx = list.findIndex((p) => p.id === id);
      if (idx < 0) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
      const entry = list[idx];
      list.splice(idx, 1);
      saveVoicePoints(list);
      try { fs.unlinkSync(path.join(VOICE_POINTS_DIR, entry.file)); } catch { /* already gone */ }
      log({ event: 'voice_prayer_point_deleted', id });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/voice-prayer-points') {
      const chunks = [];
      let size = 0;
      let tooBig = false;
      req.on('data', (chunk) => {
        if (tooBig) return;
        size += chunk.length;
        if (size > MAX_VOICE_BYTES) {
          tooBig = true;
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'audio too large' }));
          req.destroy();
        } else chunks.push(chunk);
      });
      req.on('end', () => {
        if (tooBig) return;
        const buf = Buffer.concat(chunks);
        if (!buf.length) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'empty audio' }));
          return;
        }
        // Memory-verse voice: once per person per group per prayer day.
        // A repeat send returns the first voice, never a duplicate.
        const vKind = String(url.searchParams.get('kind') || 'prayer-point').slice(0, 40);
        const vNameRaw = cleanName(url.searchParams.get('name') || '').slice(0, 60);
        const vName = (String(url.searchParams.get('kind') || '') === 'memory-verse' && isSumathiStalinName(vNameRaw)) ? 'Sumathi Stalin' : vNameRaw;
        const vGroupRaw = String(url.searchParams.get('group') || '');
        const vGroup = /^[A-Za-z0-9-]{1,20}$/.test(vGroupRaw) ? vGroupRaw : '';
        // Restore may pass the voice's original prayerDay so an old
        // voice never re-dates to today and attaches to a Done-only entry.
        const vDayRaw = String(url.searchParams.get('prayerDay') || '');
        const vDay = /^\d{4}-\d{2}-\d{2}$/.test(vDayRaw) ? vDayRaw : (vKind === 'memory-verse' ? dailyDayStr() : prayerDayStr());
        if (vKind === 'memory-verse' && vName && vGroup) {
          const normV = (n) => cleanName(n).replace(/^(sis|bro)\.\s*/i, '').toLowerCase();
          const dup = loadVoicePoints().find((x) => (x.kind || '') === 'memory-verse' && x.prayerDay === vDay && String(x.group || '') === vGroup && normV(x.name || '') === normV(vName));
          if (dup) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, id: dup.id, duplicate: true }));
            return;
          }
        }
        // Original sent time (Sujitha 2026-12-29): a restore re-upload
        // passes the voice's original receivedAt + sentAtKnown, so the
        // listen page never shows the restore/upload time as sent time.
        // A fresh member send has no receivedAt param: now, known.
        const vRecvRaw = String(url.searchParams.get('receivedAt') || '');
        const vRecv = vRecvRaw ? new Date(vRecvRaw) : null;
        const vReceivedAt = (vRecv && !isNaN(vRecv) && vRecv.getTime() <= Date.now()) ? vRecv.toISOString() : new Date().toISOString();
        const vSentAtKnown = vRecvRaw ? url.searchParams.get('sentAtKnown') === '1' : true;
        const ext = voiceExt(req.headers['content-type'] || 'audio/webm');
        const id = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
        fs.mkdirSync(VOICE_POINTS_DIR, { recursive: true });
        const file = id + '.' + ext;
        fs.writeFileSync(path.join(VOICE_POINTS_DIR, file), buf);
        const list = loadVoicePoints();
        list.push({ id, file, ext, size: buf.length, prayerDay: vDay, receivedAt: vReceivedAt, sentAtKnown: vSentAtKnown, kind: vKind, name: vName, group: vGroup });
        while (list.length > MAX_VOICE_ENTRIES) {
          const old = list.shift();
          try { fs.unlinkSync(path.join(VOICE_POINTS_DIR, old.file)); } catch { /* already gone */ }
        }
        saveVoicePoints(list);
        log({ event: 'voice_prayer_point', id, prayerDay: vDay, size: buf.length, ext });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, id }));
      });
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'method not allowed' }));
    return;
  }

  if (url.pathname === '/api/worship-songs' || url.pathname.startsWith('/api/worship-songs/')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method === 'GET' && url.pathname === '/api/worship-songs/search') {
      const q = String(url.searchParams.get('q')||'').slice(0,200).trim();
      const songUrl = String(url.searchParams.get('url')||'').slice(0,500);
      if (!q) { res.writeHead(400,{'Content-Type':'application/json'}); res.end(JSON.stringify({error:'q required'})); return; }
      (async()=>{
        // A video is shown only when its title really matches this song.
        // Never fall back to the first result: a wrong-song video under the
        // right text confused the sisters (2026-12-18). No match = no video.
        const normTa = s => String(s||'').toLowerCase().replace(/[^\u0B80-\u0BFFa-z0-9 ]/g,' ').replace(/\s+/g,' ').trim();
        const normEnTok = w => w.toLowerCase().replace(/[^a-z]/g,'')
          .replace(/dh/g,'t').replace(/th/g,'t').replace(/zh/g,'l')
          .replace(/aa/g,'a').replace(/ee/g,'i').replace(/oo/g,'u')
          .replace(/ae/g,'e').replace(/d/g,'t').replace(/z/g,'s');
        const taTokens = [...new Set(normTa(q).split(' ').filter(w=>/[\u0B80-\u0BFF]/.test(w)&&w.length>1))];
        let slugTokens = [];
        try {
          const seg = new URL(songUrl).pathname.split('/').filter(Boolean).pop()||'';
          slugTokens = [...new Set(seg.replace(/\.html?$/i,'').split(/[-_]/)
            .filter(w=>/^[a-z]{3,}$/i.test(w)&&!/^(lyrics|song|songs|tamil|christian|thuthi|abishegam|aaradhanai)$/i.test(w))
            .map(normEnTok).filter(w=>w.length>2))];
        } catch(e) {}
        const scoreTitle = title => {
          const nt = normTa(title);
          if (taTokens.length && nt.includes(normTa(q))) return 100;
          const taHit = taTokens.filter(w=>nt.includes(w)).length;
          const taRatio = taTokens.length ? taHit/taTokens.length : 0;
          const enToks = new Set(String(title||'').toLowerCase().split(/[^a-z]+/).filter(Boolean).map(normEnTok));
          const slugHit = slugTokens.filter(w=>enToks.has(w)).length;
          const slugRatio = slugTokens.length ? slugHit/slugTokens.length : 0;
          const pass = taRatio>=0.66 || slugRatio>=0.66 || (taTokens.length>=3 && slugTokens.length>=3 && taRatio>=0.5 && slugRatio>=0.5)
            || (taTokens.length===1 && taHit===1) || (slugTokens.length===1 && slugHit===1);
          return pass ? Math.max(taRatio,slugRatio)*90 + Math.min(taRatio,slugRatio)*10 : -1;
        };
        const candidates = new Map(); // id -> {id,title,rank}
        const addCand = (id,title,rank)=>{ if(id && !candidates.has(id)) candidates.set(id,{id,title:title||'',rank}); };
        // Candidate from the song's own lyrics page, title-checked like the rest.
        if (songUrl) {
          try {
            const host = new URL(songUrl).hostname.toLowerCase();
            const allowed = ['lovelychrist.com','tamilchristianworship.com','tamilchristianworld.com','tamilchristiansongs.in','tamilchristiansongs.org','christianppttamil.com','sujithasamuel30.github.io','worldtamilchristians.com','christsquare.com'];
            if (allowed.some(h=>host===h||host.endsWith('.'+h))) {
              const html = await (await fetch(songUrl,{headers:{'User-Agent':'Mozilla/5.0'},signal:AbortSignal.timeout(8000)})).text();
              const ids = [...new Set([...html.matchAll(/(?:youtube\.com\/(?:embed\/|watch\?v=)|youtu\.be\/)([A-Za-z0-9_-]{11})/g)].map(m=>m[1]))].slice(0,3);
              for (const id of ids) {
                try {
                  const o = await fetch('https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v='+id+'&format=json',{signal:AbortSignal.timeout(6000)});
                  if (o.ok) { const j = await o.json(); addCand(id,j.title||'',-1); }
                } catch(e) {}
              }
            }
          } catch(e) {}
        }
        const queries = [];
        if (slugTokens.length>=2) {
          try { queries.push(new URL(songUrl).pathname.split('/').filter(Boolean).pop().replace(/\.html?$/i,'').replace(/[-_]/g,' ')+' Tamil Christian song'); } catch(e) {}
        }
        queries.push(q+' Tamil Christian song');
        await Promise.all(queries.map(async query=>{
          try {
            const html = await (await fetch('https://www.youtube.com/results?search_query='+encodeURIComponent(query),{headers:{'User-Agent':'Mozilla/5.0'},signal:AbortSignal.timeout(10000)})).text();
            let rank = 0;
            for (const m of html.matchAll(/"videoRenderer":\{"videoId":"([A-Za-z0-9_-]{11})"[\s\S]{0,800}?"title":\{"runs":\[\{"text":"((?:[^"\\]|\\.)*)"/g)) {
              let title = m[2];
              try { title = JSON.parse('"'+title.replace(/"/g,'\\"')+'"'); } catch(e) { title = title.replace(/\\u0026/g,'&'); }
              addCand(m[1],title,rank++);
              if (rank>=25) break;
            }
          } catch(e) {}
        }));
        const ranked = [...candidates.values()]
          .map(c=>({...c,score:scoreTitle(c.title)}))
          .filter(c=>c.score>=0)
          .sort((a,b)=>b.score-a.score || a.rank-b.rank);
        for (const c of ranked.slice(0,8)) {
          try {
            const o = await fetch('https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v='+c.id+'&format=json',{signal:AbortSignal.timeout(6000)});
            if (o.ok) {
              res.writeHead(200,{'Content-Type':'application/json'});
              res.end(JSON.stringify({url:'https://www.youtube.com/watch?v='+c.id,title:c.title}));
              return;
            }
          } catch(e) {}
        }
        res.writeHead(404,{'Content-Type':'application/json'});
        res.end(JSON.stringify({error:'no matching video'}));
      })().catch(()=>{ try{res.writeHead(502,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'search failed'}));}catch(e){} });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/worship-songs/lyrics') {
      const q = String(url.searchParams.get('q')||'').slice(0,200);
      const exactUrl = String(url.searchParams.get('url')||'').slice(0,500);
      if (!q && !exactUrl) { res.writeHead(400,{'Content-Type':'application/json'}); res.end(JSON.stringify({error:'q required'})); return; }
      (async()=>{
        try{
          // Exact song text: fetch the very lyrics page linked to the touched
          // song title, so a similar-titled song never shows another text.
          if (exactUrl) {
            const allowedHosts = ['lovelychrist.com','tamilchristianworship.com','tamilchristianworld.com','tamilchristiansongs.in','tamilchristiansongs.org','christianppttamil.com','sujithasamuel30.github.io','worldtamilchristians.com','christsquare.com'];
            let host = '';
            try { host = new URL(exactUrl).hostname.toLowerCase(); } catch(e) {}
            if (allowedHosts.some(h => host === h || host.endsWith('.' + h))) {
              try {
                const html = await (await fetch(exactUrl,{headers:{'User-Agent':'Mozilla/5.0'}})).text();
                const decode = t => t.replace(/&nbsp;/g,' ').replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&#(\d+);/g,(m,n)=>String.fromCharCode(+n));
                let lines = decode(html
                  .replace(/<script[\s\S]*?<\/script>/gi,'').replace(/<style[\s\S]*?<\/style>/gi,'')
                  .replace(/<nav[\s\S]*?<\/nav>/gi,'').replace(/<header[\s\S]*?<\/header>/gi,'').replace(/<footer[\s\S]*?<\/footer>/gi,'')
                  .replace(/<br\s*\/?>/gi,'\n').replace(/<\/(p|div|li|h[1-6]|tr)>/gi,'\n')
                  .replace(/<[^>]+>/g,' '))
                  .split('\n').map(l=>l.replace(/\s+/g,' ').trim())
                  .filter(l => /[\u0B80-\u0BFF]/.test(l) && l.length>1 && l.length<220 && !l.includes('http'));
                const navWords = ['முகப்பு','பகிர்','கருத்து','லேபிள்','வகைகள்','அடுத்த பதிவு','முந்தைய பதிவு','தேடல்','உள்நுழை','பதிவு செய்','எங்களைப் பற்றி','தொடர்பு கொள்ள'];
                lines = lines.filter(l => !navWords.some(w => l === w || (l.length < 30 && l.includes(w))));
                // Start at the song title line when it appears, so page menus
                // above the lyrics are dropped.
                if (q) {
                  const core = q.split(/\s+/).slice(0,3).join(' ');
                  const idx = lines.findIndex(l => l.includes(core));
                  if (idx > 0) lines = lines.slice(idx);
                }
                lines = lines.filter(l => !/skip to content/i.test(l));
                // Cut related-song lists at the page bottom, so another
                // song's name/text never appears under this song.
                let cut = lines.length;
                for (let i = 5; i < lines.length; i++) {
                  if (lines[i].includes('·') || /related|popular posts|recent posts|you may also/i.test(lines[i])) { cut = i; break; }
                  if (/^[A-Za-z]/.test(lines[i]) && /^[A-Za-z]/.test(lines[i+1]||'') && /^[A-Za-z]/.test(lines[i+2]||'')) { cut = i; break; }
                }
                lines = lines.slice(0, cut);
                const dedup = [];
                for (const l of lines) { if (dedup[dedup.length-1] !== l) dedup.push(l); }
                if (dedup.length >= 2) {
                  res.writeHead(200,{'Content-Type':'application/json'});
                  res.end(JSON.stringify({text:dedup.slice(0,90).join('\n'),source:exactUrl,exact:true}));
                  return;
                }
              } catch(e) {}
            }
            if (!q) { res.writeHead(404,{'Content-Type':'application/json'}); res.end(JSON.stringify({error:'not found'})); return; }
          }
          try{
            const yt=await (await fetch('https://www.youtube.com/results?search_query='+encodeURIComponent(q+' Tamil Christian song'),{headers:{'User-Agent':'Mozilla/5.0'}})).text();
            const vid=(yt.match(/"videoId":"([A-Za-z0-9_-]{11})"/)||[])[1];
            if(vid){
              const page=await (await fetch('https://www.youtube.com/watch?v='+vid,{headers:{'User-Agent':'Mozilla/5.0'}})).text();
              const desc=(page.match(/"shortDescription":"((?:[^"\\]|\\.)*)"/)||[])[1]||'';
              const clean=desc.replace(/\\n/g,'\n').replace(/\\u0026/g,'&');
              const lines=clean.split('\n').map(l=>l.trim()).filter(l=>/[\u0B80-\u0BFF]/.test(l)&&l.length>5&&l.length<200&&!l.includes('http'));
              if(lines.length>=2){
                res.writeHead(200,{'Content-Type':'application/json'});
                res.end(JSON.stringify({text:lines.slice(0,6).join('\n')}));
                return;
              }
            }
          }catch(e){}
          let links=[];
          for(const engine of ['https://html.duckduckgo.com/html/?q=','https://lite.duckduckgo.com/lite/?q=','https://www.bing.com/search?format=rss&q=']){
            try{
              const sr = await (await fetch(engine+encodeURIComponent(q+' Tamil Christian song lyrics'),{headers:{'User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'}})).text();
              links.push(...[...sr.matchAll(/uddg=([^&"]+)/g)].map(m=>decodeURIComponent(m[1])));
              links.push(...[...sr.matchAll(/<a[^>]+href="(https?:\/\/[^"]+)"/g)].map(m=>m[1]).filter(u=>!u.includes('bing.com')&&!u.includes('microsoft.com')&&!u.includes('duckduckgo.com')));
            }catch(e){}
            if(links.length>=5)break;
          }
          links=[...new Set(links)];
          for(const link of links.slice(0,8)){
            try{
              const html=await (await fetch(link,{headers:{'User-Agent':'Mozilla/5.0'}})).text();
              const text=html.replace(/<script[\s\S]*?<\/script>/g,'').replace(/<style[\s\S]*?<\/style>/g,'')
                .replace(/<br\s*\/?>/g,'\n').replace(/<\/p>/g,'\n').replace(/<[^>]+>/g,' ')
                .replace(/&nbsp;/g,' ').replace(/&amp;/g,'&');
              const lines=text.split('\n').map(l=>l.trim()).filter(l=>/[\u0B80-\u0BFF]/.test(l)&&l.length>5&&l.length<200);
              if(lines.length>=3){
                res.writeHead(200,{'Content-Type':'application/json'});
                res.end(JSON.stringify({text:lines.slice(0,10).join('\n'),source:link}));
                return;
              }
            }catch(e){}
          }
          res.writeHead(404,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'not found'}));
        }catch(e){res.writeHead(502,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'failed'}));}
      })();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/worship-songs') {
      const list = loadWorshipSongs().slice().sort((a,b)=>String(b.receivedAt||'').localeCompare(String(a.receivedAt||'')));
      res.writeHead(200, {'Content-Type':'application/json'});
      res.end(JSON.stringify({weekStart:new Date(worshipWeekStartMs()).toISOString(),deletedKeys:[...deletedWorshipKeys],songs:list.map(p=>({id:p.id,name:p.name,kind:p.kind,filename:p.filename,receivedAt:p.receivedAt,size:p.size,ext:p.ext,text:p.text||'',url:'/api/worship-songs/'+p.id}))}));
      return;
    }
    if (req.method === 'GET') {
      const id = url.pathname.split('/').pop();
      if (!/^[A-Za-z0-9_-]+$/.test(id||'')) { res.writeHead(400); res.end('bad id'); return; }
      const entry = loadWorshipSongs().find(p=>p.id===id);
      if (!entry) { res.writeHead(404); res.end('not found'); return; }
      const file = path.join(WORSHIP_SONGS_DIR, entry.file);
      if (!fs.existsSync(file)) { res.writeHead(404); res.end('audio missing'); return; }
      res.writeHead(200, {'Content-Type':voiceMime(entry.ext),'Content-Length':fs.statSync(file).size});
      fs.createReadStream(file).pipe(res); return;
    }
    if (req.method === 'DELETE') {
      const id = url.pathname.split('/').pop();
      const list = loadWorshipSongs(); const idx = list.findIndex(p=>p.id===id);
      if (idx<0) { res.writeHead(404,{'Content-Type':'application/json'}); res.end(JSON.stringify({error:'not found'})); return; }
      const entry=list[idx]; deletedWorshipKeys.add([entry.name,entry.kind,entry.text||''].join('|')); list.splice(idx,1); saveWorshipSongs(list);
      try{fs.unlinkSync(path.join(WORSHIP_SONGS_DIR,entry.file));}catch{}
      res.writeHead(200,{'Content-Type':'application/json'}); res.end(JSON.stringify({ok:true,id})); return;
    }
    if (req.method === 'POST' && url.pathname === '/api/worship-songs') {
      const name = String(url.searchParams.get('name')||'').slice(0,60);
      const kind = url.searchParams.get('kind')==='abishegam' ? 'abishegam' : 'aaradhanai';
      const filename = String(url.searchParams.get('filename')||'song').slice(0,120);
      if (!name) { res.writeHead(400,{'Content-Type':'application/json'}); res.end(JSON.stringify({error:'name required'})); return; }
      const text = String(url.searchParams.get('text')||'').slice(0,300);
      if (text) {
        // One pair per India day (Sujitha 2026-12-29): max 1 aaradhanai +
        // 1 abishegam today; same-day second blocked, next day allowed.
        // Restore re-posts carry their original receivedAt, so check the
        // day of the entry being posted, not just today.
        const _ra0=url.searchParams.get('receivedAt');const _rad0=_ra0?new Date(_ra0):null;
        const _when=(_rad0&&!isNaN(_rad0)&&_rad0.getTime()<=Date.now())?_rad0:new Date();
        const _dayStart=worshipDayStartMs(_when);
        if (loadWorshipSongs().filter(x=>x.name===name&&x.kind===kind&&new Date(x.receivedAt||0).getTime()>=_dayStart&&new Date(x.receivedAt||0).getTime()<_dayStart+86400000).length>=1) {
          res.writeHead(409,{'Content-Type':'application/json'});
          res.end(JSON.stringify({error:'one-pair-today',message:'இன்று ஏற்கனவே ஒரு ஆராதனை பாடல், ஒரு அபிஷேக பாடல் select பண்ணிட்டீங்க. நாளை மறுபடியும் select பண்ணலாம்.'}));return;
        }
        const isSeedRestore=WORSHIP_SEED_HISTORY.some(x=>x.name===name&&x.kind===kind&&normSongTitle(x.text)===normSongTitle(text))
          && !loadWorshipSongs().some(x=>x.name===name&&x.kind===kind&&normSongTitle(x.text||'')===normSongTitle(text));
        if (!isSeedRestore && isRecentWorshipDup(text)) {
          res.writeHead(409,{'Content-Type':'application/json'});
          res.end(JSON.stringify({error:'repeat',message:WORSHIP_REPEAT_MSG}));return;
        }
        const id=Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,8);
        const list=loadWorshipSongs();
        const _ra=url.searchParams.get('receivedAt');const _rad=_ra?new Date(_ra):null;const receivedAt=(_rad&&!isNaN(_rad)&&_rad.getTime()<=Date.now())?_rad.toISOString():new Date().toISOString();
        list.push({id,file:'',ext:'txt',size:0,name,kind,filename:'',text,receivedAt});
        deletedWorshipKeys.delete([name,kind,text].join('|')); // re-selected after delete: active again, guard may restore it
        saveWorshipSongs(list);
        res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:true,id}));return;
      }
      const chunks=[]; let size=0, tooBig=false;
      req.on('data',chunk=>{ if(tooBig) return; size+=chunk.length;
        if(size>MAX_SONG_BYTES){tooBig=true;res.writeHead(413,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'song too large'}));req.destroy();}
        else chunks.push(chunk); });
      req.on('end',()=>{ if(tooBig) return; const buf=Buffer.concat(chunks);
        if(!buf.length){res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'empty'}));return;}
        const ext=voiceExt(req.headers['content-type']||filename);
        const id=Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,8);
        fs.mkdirSync(WORSHIP_SONGS_DIR,{recursive:true});
        const file=id+'.'+ext; fs.writeFileSync(path.join(WORSHIP_SONGS_DIR,file),buf);
        const list=loadWorshipSongs();
        list.push({id,file,ext,size:buf.length,name,kind,filename,receivedAt:new Date().toISOString()});
        saveWorshipSongs(list);
        log({event:'worship_song',id,name,kind,size:buf.length});
        res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:true,id}));
      }); return;
    }
    res.writeHead(405,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'method not allowed'}));return;
  }

  if (url.pathname === '/api/vedha-topics') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ selections: loadVedhaTopics() }));
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; if (body.length > 10000) req.destroy(); });
      req.on('end', () => {
        let payload = {};
        try { payload = JSON.parse(body || '{}'); } catch {}
        const raw = cleanName(payload.name || '');
        const week = parseInt(payload.week, 10);
        const day = cleanName(payload.day || '').slice(0, 30);
        const title = cleanName(payload.title || '').slice(0, 200);
        const verse = cleanName(payload.verse || '').slice(0, 60);
        if (!raw || raw.length > MAX_NAME_LEN || ![1,2,3].includes(week) || !day || !title) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'name, week, day, title required' }));
          return;
        }
        const name = canonicalName(raw, []) || withSis(raw);
        const list = loadVedhaTopics();
        const mine = list.find((x) => normName(x.name) === normName(name));
        if (mine) {
          if (mine.week === week && mine.day === day && mine.title === title) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, already: true, selection: mine, selections: list }));
          } else {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'already-selected', message: 'நீங்கள் ஏற்கனவே ஒரு தலைப்பு தேர்ந்தெடுத்துவிட்டீர்கள்.', selection: mine, selections: list }));
          }
          return;
        }
        const taken = list.find((x) => x.title === title);
        if (taken) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'topic-taken', message: 'இந்தத் தலைப்பு ஏற்கனவே தேர்ந்தெடுக்கப்பட்டது.', selections: list }));
          return;
        }
        const selection = { id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8), name, week, day, title, verse, receivedAt: new Date().toISOString() };
        list.push(selection);
        saveVedhaTopics(list);
        log({ event: 'vedha_topic', name, week, day });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, selection, selections: list }));
      });
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'method not allowed' }));
    return;
  }

  if (url.pathname === '/api/jeeva-kids-state') {
    res.setHeader('Access-Control-Allow-Origin','*');res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');res.setHeader('Access-Control-Allow-Headers','Content-Type');
    if(req.method==='OPTIONS'){res.writeHead(204);res.end();return}
    if(req.method==='GET'){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(loadKidsState()));return}
    if(req.method==='POST'){let body='';req.on('data',c=>{body+=c;if(body.length>500000)req.destroy()});req.on('end',()=>{let inc={};try{inc=JSON.parse(body||'{}')}catch{}const merged=mergeKidsState(loadKidsState(),inc);saveKidsState(merged);res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(merged))});return}
  }

  if (url.pathname === '/api/attendance') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ records: loadAttendance() }));
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; if (body.length > 50000) req.destroy(); });
      req.on('end', () => {
        let payload = {};
        try { payload = JSON.parse(body || '{}'); } catch {}
        const list = loadAttendance();
        if (payload.delete) {
          const date = String(payload.date || ''), part = String(payload.part || '');
          const next = list.filter((r) => !(r.date === date && r.part === part));
          saveAttendance(next);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, deleted: list.length - next.length, records: next }));
          return;
        }
        const record = cleanAttendanceRecord(payload.ensure && payload.record ? payload.record : payload);
        if (!record) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'date and part required' }));
          return;
        }
        const idx = list.findIndex((r) => r.date === record.date && r.part === record.part);
        if (payload.ensure && idx >= 0) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, already: true, record: list[idx], records: list }));
          return;
        }
        if (idx >= 0) list[idx] = record; else list.push(record);
        saveAttendance(list);
        log({ event: 'attendance', date: record.date, part: record.part, present: record.present.length });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, record, records: list }));
      });
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'method not allowed' }));
    return;
  }

  if (url.pathname === '/api/night-chain-done') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ date: indiaDateStr(), records: loadNightChain() }));
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; if (body.length > 50000) req.destroy(); });
      req.on('end', () => {
        let payload = {};
        try { payload = JSON.parse(body || '{}'); } catch {}
        const list = loadNightChain();
        const norm = (n) => String(n || '').trim().toLowerCase().replace(/^sis\.?\s*/i, '');
        if (payload.delete) {
          const date = String(payload.date || ''), name = String(payload.name || '');
          const next = list.filter((r) => !(r.date === date && norm(r.name) === norm(name)));
          saveNightChain(next);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, deleted: list.length - next.length, records: next }));
          return;
        }
        const src = payload.ensure && payload.record ? payload.record : payload;
        const name = cleanName(src.name || '').slice(0, 80);
        const date = /^\d{4}-\d{2}-\d{2}$/.test(String(src.date || '')) ? String(src.date) : indiaDateStr();
        if (!name) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'name required' })); return; }
        const existing = list.find((r) => r.date === date && norm(r.name) === norm(name));
        if (existing) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, already: true, record: existing, records: list }));
          return;
        }
        const record = { date, name, time: typeof src.time === 'string' && src.time ? src.time.slice(0, 40) : indiaTimeStr() };
        list.push(record); saveNightChain(list);
        log({ event: 'night_chain_done', date, name });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, record, records: list }));
      });
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'method not allowed' }));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found');
});

server.listen(PORT, () => {
  console.log(`Ekkala Thoni WhatsApp auto-reply listening on port ${PORT}`);
  console.log(`DRY_RUN=${DRY_RUN} (no Meta credentials => classify + log only)`);
  console.log(`Reply delay: ${REPLY_DELAY_MS / 3600000} hours after the member messages (change with REPLY_DELAY_HOURS)`);
  console.log(`Templates: prayer=${TEMPLATES.prayer} (${fs.existsSync(TEMPLATES.prayer) ? 'found' : 'MISSING'})`);
  console.log(`           offering=${TEMPLATES.offering} (${fs.existsSync(TEMPLATES.offering) ? 'found' : 'MISSING'})`);
  console.log(`           joining=${TEMPLATES.joining} (${fs.existsSync(TEMPLATES.joining) ? 'found' : 'NOT SENT YET — joining messages will be logged, not auto-replied'})`);
  console.log(`Verify token: ${VERIFY_TOKEN === 'ekkala-thoni-verify' ? 'DEFAULT — set WHATSAPP_VERIFY_TOKEN in .env' : 'set'}`);
  console.log(`Log file: ${LOG_FILE}`);
});

// Every 30 seconds, send any queued reply whose 2-hour wait is over.
// Also runs once at startup, so replies queued before a restart still go out.
setInterval(() => { processDueReplies().catch((e) => log({ event: 'queue_timer_error', error: String(e).slice(0, 200) })); }, 30000);
processDueReplies().catch((e) => log({ event: 'queue_startup_error', error: String(e).slice(0, 200) }));

// Exported for local tests (test-ocr.js) — the server still starts
// normally when run directly.
module.exports = { looksLikePaymentReceipt, _test: { computePerfect, mondayOfWeek, weekdayOf, addDays, prayerDayStr, nationWeekStr, loadPrayerDone, computeNationMonthly } };
