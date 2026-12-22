/**
 * Meeting notes action items → Discord
 *
 * Reads the meeting-notes Google Docs in one Drive folder (and its subfolders) and
 * posts a weekly digest of every action item that is still open, pinging the
 * people they mention, with a link to the exact line in the doc.
 *
 * Action items are the lines under any heading (or short bold line) containing
 * "Action Items", e.g. "General Action Items". The section ends at the next heading.
 * Owners are found from @email mentions, typed emails, and person chips.
 * An item counts as DONE when its text is crossed out (strikethrough), or the line
 * starts with "DONE" or ✅. Ticking a checklist box alone does NOT count: Google
 * doesn't let scripts see whether a checkbox is ticked.
 *
 * Runs as a standalone Apps Script project. See the setup steps at the bottom.
 */

const CONFIG = {
  // Lines under a heading matching this are treated as action items.
  // Matches "General Action Items" or "Action Items" but not "Past Topics and Action Items".
  SECTION_PATTERN: /^(general\s+)?action items$/i,
  // A line matching this also ends the section, e.g. "6:26PM - Transition to ...".
  SECTION_END_PATTERN: /^\d{1,2}:\d{2}\s*([AP]M)?\s*-/i,
  // The weekly digest ignores docs nobody has edited in this many days.
  DIGEST_MAX_AGE_DAYS: 180,
  // Ignore meeting notes created before this (midnight Mountain Time), even if
  // they're edited later, so older notes never post.
  EARLIEST_MEETING_DATE: new Date('2026-11-01T00:00:00-06:00'),
  // When the weekly digest posts (in the project's time zone).
  DIGEST_WEEKDAY: ScriptApp.WeekDay.SATURDAY,
  DIGEST_HOUR: 9,
  USERNAME: 'ABQueer WCS Tasks',
};

const DAY_MS = 24 * 60 * 60 * 1000;
const EMAIL_RE = /@?[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const DISCORD_MESSAGE_MAX = 1900; // Discord's limit is 2000; leave some margin.

/* ----------------------------- Entry points ----------------------------- */

/** Run once from the editor to install all triggers (safe to re-run). */
function installTriggers() {
  // 'checkForNewItems' is listed so older installs lose that trigger too.
  const handlers = ['checkForNewItems', 'postWeeklyDigest', 'retryPending'];
  ScriptApp.getProjectTriggers()
    .filter((t) => handlers.indexOf(t.getHandlerFunction()) !== -1)
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('postWeeklyDigest').timeBased()
    .onWeekDay(CONFIG.DIGEST_WEEKDAY).atHour(CONFIG.DIGEST_HOUR).create();
  ScriptApp.newTrigger('retryPending').timeBased().everyMinutes(10).create();
}

/** Posts every open action item, grouped by meeting. Runs weekly. */
function postWeeklyDigest() {
  const lines = buildDigest_(true);
  if (lines) postMessages_(lines);
}

/** Run from the editor to see the digest in the log without posting it or changing any doc. */
function previewDigest() {
  console.log((buildDigest_(false) || ['No open action items.']).join('\n'));
}

/* ------------------------------ Reading docs ----------------------------- */

/**
 * The digest's lines, or null if nothing is open. With addBookmarks, items get a
 * bookmark in the doc (once; it's reused every week) so the link opens their exact line.
 */
function buildDigest_(addBookmarks) {
  const docs = listMeetingDocs_(Date.now() - CONFIG.DIGEST_MAX_AGE_DAYS * DAY_MS)
    .sort((a, b) => b.getDateCreated() - a.getDateCreated());
  const lines = [];
  let count = 0;
  docs.forEach((file) => {
    const doc = DocumentApp.openById(file.getId());
    const open = findActionItems_(doc).filter((i) => !i.done);
    if (!open.length) return;
    const unmarked = addBookmarks ? open.filter((i) => !i.bookmarkId) : [];
    unmarked.forEach((item) => {
      const bookmark = doc.addBookmark(doc.newPosition(item.paragraph, 0));
      item.url = docUrl_(doc) + '#bookmark=' + bookmark.getId();
    });
    count += open.length;
    lines.push('', `__${link_(doc.getName(), docUrl_(doc))}__`);
    open.forEach((item) => lines.push(formatItem_(item)));
    if (unmarked.length) doc.saveAndClose();
  });
  if (!count) return null;
  return [`**Open action items: ${count}**`].concat(lines);
}

/** Google Docs in the meeting-notes folder (and subfolders) edited since `sinceMs`. */
function listMeetingDocs_(sinceMs) {
  const results = [];
  const walk = (folder) => {
    const files = folder.getFilesByType(MimeType.GOOGLE_DOCS);
    while (files.hasNext()) {
      const file = files.next();
      if (file.getLastUpdated().getTime() >= sinceMs &&
          file.getDateCreated() >= CONFIG.EARLIEST_MEETING_DATE) {
        results.push(file);
      }
    }
    const subfolders = folder.getFolders();
    while (subfolders.hasNext()) walk(subfolders.next());
  };
  walk(DriveApp.getFolderById(getRequiredProperty_('MEETING_NOTES_FOLDER_ID')));
  return results;
}

function findActionItems_(doc) {
  // Map each bookmarked paragraph to its bookmark, so posted items can be recognized.
  const bookmarks = {};
  doc.getBookmarks().forEach((b) => {
    const paragraph = enclosingParagraph_(b.getPosition().getElement());
    if (paragraph) bookmarks[pathOf_(paragraph)] = b.getId();
  });

  const items = [];
  let inSection = false;
  doc.getBody().getParagraphs().forEach((p) => {
    const text = p.getText().trim();
    const isHeading = p.getHeading() !== DocumentApp.ParagraphHeading.NORMAL;
    const isBoldLabel = p.getType() === DocumentApp.ElementType.PARAGRAPH &&
      text.length > 0 && text.length <= 80 && p.editAsText().isBold() === true;
    if (isHeading || isBoldLabel || CONFIG.SECTION_END_PATTERN.test(text)) {
      inSection = CONFIG.SECTION_PATTERN.test(text);
      return;
    }
    if (!inSection) return;

    const parsed = parseParagraph_(p);
    if (!parsed.text) return;
    const bookmarkId = bookmarks[pathOf_(p)];
    items.push({
      paragraph: p,
      text: parsed.text,
      done: parsed.done,
      bookmarkId: bookmarkId,
      url: bookmarkId ? docUrl_(doc) + '#bookmark=' + bookmarkId : docUrl_(doc),
    });
  });
  return items;
}

/** The paragraph's text (person chips become their email) and whether it's done. */
function parseParagraph_(p) {
  let text = '';
  let hasText = false;
  let allStruck = true;
  for (let i = 0; i < p.getNumChildren(); i++) {
    const child = p.getChild(i);
    const type = child.getType();
    if (type === DocumentApp.ElementType.TEXT) {
      const t = child.asText();
      const s = t.getText();
      text += s;
      if (s.trim()) {
        hasText = true;
        if (t.isStrikethrough() !== true) allStruck = false; // null means partly struck
      }
    } else if (type === DocumentApp.ElementType.PERSON) {
      text += child.asPerson().getEmail();
    }
  }
  text = text.replace(/\s+/g, ' ').trim();
  const done = (hasText && allStruck) || /^(✅|☑|✔|\[x\]|done\b)/i.test(text);
  return { text: text, done: done };
}

/** The doc's edit URL. (getUrl() gives an /open?id= link, which can lose the #bookmark.) */
function docUrl_(doc) {
  return 'https://docs.google.com/document/d/' + doc.getId() + '/edit';
}

function enclosingParagraph_(el) {
  while (el) {
    const type = el.getType();
    if (type === DocumentApp.ElementType.PARAGRAPH || type === DocumentApp.ElementType.LIST_ITEM) return el;
    el = el.getParent();
  }
  return null;
}

/** A stable key for an element: its child indexes from the document root. */
function pathOf_(el) {
  const parts = [];
  let parent = el.getParent();
  while (parent) {
    parts.unshift(parent.getChildIndex(el));
    el = parent;
    parent = el.getParent();
  }
  return parts.join('.');
}

/* ---------------------------- Discord messages ---------------------------- */

function formatItem_(item) {
  const text = truncate_(item.text, 300).replace(EMAIL_RE, (m) => mentionFor_(m.replace(/^@/, '')));
  return `• ${text} — ${link_('open', item.url)}`;
}

/** A Discord ping if the email has a `discord:<email>` script property, else a plain name. */
function mentionFor_(email) {
  const id = PropertiesService.getScriptProperties().getProperty('discord:' + email.toLowerCase());
  return id ? `<@${id.trim()}>` : '@' + email.split('@')[0];
}

function link_(label, url) {
  return `[${label.replace(/[\[\]]/g, '')}](${url})`;
}

/** Packs lines into as few Discord messages as fit, and sends them. */
function postMessages_(lines) {
  const webhookUrl = getRequiredProperty_('DISCORD_WEBHOOK_URL');
  const chunks = [];
  let current = '';
  lines.forEach((line) => {
    line = truncate_(line, DISCORD_MESSAGE_MAX);
    if (current && current.length + 1 + line.length > DISCORD_MESSAGE_MAX) {
      chunks.push(current);
      current = '';
    }
    current = current ? current + '\n' + line : line;
  });
  if (current.trim()) chunks.push(current);

  chunks.forEach((content, i) => {
    if (i) Utilities.sleep(1000); // stay well under Discord's webhook rate limit
    const userIds = (content.match(/<@\d+>/g) || []).map((m) => m.slice(2, -1));
    sendOrQueue_(webhookUrl, {
      username: CONFIG.USERNAME,
      content: content,
      // Ping only the mapped owners; text from the doc can't ping @everyone or roles.
      allowed_mentions: { parse: [], users: Array.from(new Set(userIds)).slice(0, 100) },
      flags: 4, // don't show a preview card for every doc link
    });
  });
}

function truncate_(text, max) {
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

function getRequiredProperty_(name) {
  const value = PropertiesService.getScriptProperties().getProperty(name);
  if (!value) throw new Error(`Set the ${name} script property (Project Settings → Script properties).`);
  return value.trim();
}

/*
 * Delivery with retries (same approach as google-form-discord-webhook.gs).
 * Discord's Cloudflare sometimes rate-limits Google's shared servers (HTTP 429,
 * "error code: 1015"). Retry a few times now; if Discord is still refusing, save
 * the message and let the `retryPending` timer resend it later.
 */

const RETRY_DELAYS_MS = [2000, 5000, 15000];
const QUEUE_PREFIX = 'pending_';

function sendOrQueue_(webhookUrl, payload) {
  const body = JSON.stringify(payload);
  let result;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) Utilities.sleep(RETRY_DELAYS_MS[attempt - 1]);
    result = sendOnce_(webhookUrl, body);
    if (result.ok) return;
    if (!isRetryable_(result.code)) {
      throw new Error(`Discord webhook failed (${result.code}): ${result.text}`);
    }
  }
  const key = QUEUE_PREFIX + Date.now() + '_' + Utilities.getUuid();
  PropertiesService.getScriptProperties().setProperty(key, body);
  console.warn(`Discord still refusing (${result.code}); saved ${key} for retryPending.`);
}

/** Time-driven trigger handler: resends messages that couldn't be delivered. */
function retryPending() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    const props = PropertiesService.getScriptProperties();
    const webhookUrl = getRequiredProperty_('DISCORD_WEBHOOK_URL');
    const keys = props.getKeys().filter((k) => k.indexOf(QUEUE_PREFIX) === 0).sort();
    for (const key of keys) {
      const body = props.getProperty(key);
      if (!body) continue;
      const result = sendOnce_(webhookUrl, body);
      if (result.ok) {
        props.deleteProperty(key);
      } else if (isRetryable_(result.code)) {
        return; // still blocked; the next run will try again
      } else {
        props.deleteProperty(key);
        throw new Error(`Dropped saved message ${key}: Discord rejected it (${result.code}): ${result.text}`);
      }
    }
  } finally {
    lock.releaseLock();
  }
}

function sendOnce_(webhookUrl, body) {
  const res = UrlFetchApp.fetch(webhookUrl, {
    method: 'post',
    contentType: 'application/json',
    payload: body,
    muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  return { ok: code >= 200 && code < 300, code: code, text: res.getContentText() };
}

function isRetryable_(code) {
  return code === 429 || code >= 500;
}

/*
 * SETUP
 *
 * 1. Discord: create a webhook for the tasks channel (Server Settings →
 *    Integrations → Webhooks → New Webhook) and copy its URL.
 * 2. Go to https://script.google.com → New project. Paste this file into Code.gs and save.
 * 3. Project Settings (gear):
 *    - Set the time zone to (GMT-07:00) Mountain Time - Denver, so the digest posts at 9am local.
 *    - Script properties:
 *        DISCORD_WEBHOOK_URL     = the webhook URL
 *        MEETING_NOTES_FOLDER_ID = the meeting-notes folder ID: the part after
 *                                  /folders/ in its Drive URL
 *        discord:<email>         = that person's Discord user ID, one per person, e.g.
 *                                  discord:someone@gmail.com = 123456789012345678
 *      To copy a Discord user ID: User Settings → Advanced → Developer Mode on,
 *      then right-click the person → Copy User ID.
 *      Keep these in Apps Script only, never in this public repo.
 * 4. Run `previewDigest` and check the log. Approve the permissions prompt.
 *    This shows exactly which lines the script sees as open action items.
 * 5. Run `installTriggers`.
 */
