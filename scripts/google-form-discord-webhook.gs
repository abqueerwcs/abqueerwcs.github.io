/**
 * Google Form → Discord webhook
 *
 * Posts every new Google Form submission to a Discord channel as an embed.
 * This runs in Google Apps Script, not in this site. See the setup steps at
 * the bottom of this file.
 */

const CONFIG = {
  // Exact question titles whose answers should NOT be posted (e.g. phone numbers).
  EXCLUDED_QUESTIONS: [],
  // Post the respondent's email, if the form collects it.
  INCLUDE_RESPONDENT_EMAIL: false,
  // Optional text above the embed, e.g. '<@&123456789012345678>' to ping a role.
  MENTION: '',
  // Name and color the webhook posts with.
  USERNAME: 'ABQueer WCS Forms',
  EMBED_COLOR: 0xd94fd9,
};

// Discord embed limits: https://discord.com/developers/docs/resources/message#embed-object-embed-limits
const LIMITS = { fields: 25, title: 256, fieldName: 256, fieldValue: 1024, total: 6000 };

/** Installable trigger handler. Runs on every form submission. */
function handleFormSubmit(e) {
  const form = FormApp.getActiveForm();
  postResponseToDiscord_(form, e.response);
}

/** Run once from the editor to install the triggers (safe to re-run). */
function installTrigger() {
  const form = FormApp.getActiveForm();
  ScriptApp.getProjectTriggers()
    .filter((t) => ['handleFormSubmit', 'retryPending'].indexOf(t.getHandlerFunction()) !== -1)
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('handleFormSubmit').forForm(form).onFormSubmit().create();
  ScriptApp.newTrigger('retryPending').timeBased().everyMinutes(10).create();
}

/** Run from the editor to repost the most recent response as a test. */
function sendTestWithLatestResponse() {
  const form = FormApp.getActiveForm();
  const responses = form.getResponses();
  if (!responses.length) throw new Error('This form has no responses yet. Submit one first.');
  postResponseToDiscord_(form, responses[responses.length - 1]);
}

function postResponseToDiscord_(form, response) {
  const webhookUrl = PropertiesService.getScriptProperties().getProperty('DISCORD_WEBHOOK_URL');
  if (!webhookUrl) {
    throw new Error('Set the DISCORD_WEBHOOK_URL script property (Project Settings → Script properties).');
  }

  const title = truncate_(`New response: ${form.getTitle()}`, LIMITS.title);
  let total = title.length;
  const fields = [];
  let omitted = 0;

  if (CONFIG.INCLUDE_RESPONDENT_EMAIL && response.getRespondentEmail()) {
    fields.push({ name: 'Respondent', value: response.getRespondentEmail(), inline: false });
    total += 'Respondent'.length + response.getRespondentEmail().length;
  }

  response.getItemResponses().forEach((itemResponse) => {
    const item = itemResponse.getItem();
    const name = truncate_(item.getTitle() || 'Untitled question', LIMITS.fieldName);
    if (CONFIG.EXCLUDED_QUESTIONS.indexOf(item.getTitle()) !== -1) return;

    const value = truncate_(formatAnswer_(item, itemResponse.getResponse()), LIMITS.fieldValue);
    // Leave room for the footer that notes omitted answers.
    if (fields.length >= LIMITS.fields - 1 || total + name.length + value.length > LIMITS.total - 100) {
      omitted++;
      return;
    }
    fields.push({ name: name, value: value, inline: false });
    total += name.length + value.length;
  });

  const embed = {
    title: title,
    url: form.getEditUrl() + '#responses',
    color: CONFIG.EMBED_COLOR,
    fields: fields,
    timestamp: response.getTimestamp().toISOString(),
  };
  if (omitted) {
    embed.footer = { text: `${omitted} more answer(s) not shown. Open the form responses to see them.` };
  }

  const payload = {
    username: CONFIG.USERNAME,
    content: CONFIG.MENTION || undefined,
    embeds: [embed],
    // Only CONFIG.MENTION can ping anyone; answers live in the embed, which never pings.
    allowed_mentions: { parse: CONFIG.MENTION ? ['roles', 'users', 'everyone'] : [] },
  };

  sendOrQueue_(webhookUrl, payload);
}

/*
 * Delivery with retries.
 *
 * Discord sits behind Cloudflare, which sometimes rate-limits Google's shared
 * Apps Script servers (HTTP 429, "error code: 1015") no matter how little this
 * script sends. So: retry a few times now, and if Discord is still refusing,
 * save the message and let the `retryPending` timer resend it later.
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
      // Throwing makes Apps Script email the trigger owner about the failure.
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
  if (!lock.tryLock(1000)) return; // another run is already working the queue
  try {
    const props = PropertiesService.getScriptProperties();
    const webhookUrl = props.getProperty('DISCORD_WEBHOOK_URL');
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

function formatAnswer_(item, answer) {
  if (answer === null || answer === undefined || answer === '' ||
      (Array.isArray(answer) && answer.length === 0)) {
    return '—';
  }

  const type = item.getType();
  if (type === FormApp.ItemType.FILE_UPLOAD) {
    return [].concat(answer).map((id) => `https://drive.google.com/open?id=${id}`).join('\n');
  }
  if (type === FormApp.ItemType.GRID || type === FormApp.ItemType.CHECKBOX_GRID) {
    const rows = type === FormApp.ItemType.GRID
      ? item.asGridItem().getRows()
      : item.asCheckboxGridItem().getRows();
    return answer
      .map((a, i) => `${rows[i]}: ${[].concat(a || []).filter(Boolean).join(', ') || '—'}`)
      .join('\n');
  }
  if (Array.isArray(answer)) return answer.join(', ');
  return String(answer);
}

function truncate_(text, max) {
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

/*
 * SETUP
 *
 * 1. Discord: Server Settings → Integrations → Webhooks → New Webhook.
 *    Pick the channel and copy the webhook URL.
 * 2. Google Forms: open the form → ⋮ menu → Apps Script.
 *    Replace the contents of Code.gs with this file and save.
 * 3. In the Apps Script editor: Project Settings (gear) → Script properties →
 *    add DISCORD_WEBHOOK_URL = <the webhook URL from step 1>.
 * 4. Back in the editor, pick `installTrigger` in the function dropdown and Run.
 *    Approve the permissions prompt (form access + external requests).
 * 5. Submit a test response, or run `sendTestWithLatestResponse`.
 */
