import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { TOKEN, startFakeTelegram } from "./fake-telegram.mjs";

const entry = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

function startPlugin(home) {
  const child = spawn(process.execPath, [entry], { env: { ...process.env, HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
  const messages = [];
  const waiters = [];
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    messages.push(msg);
    for (const w of [...waiters]) {
      if (w.match(msg)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(msg);
      }
    }
  });
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  let nextId = 1;
  return {
    child,
    exited,
    messages,
    stderr: () => stderr,
    waitFor(match, ms = 5000) {
      const found = messages.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out; stderr: ${stderr}`)), ms);
        waiters.push({ match, resolve: (m) => (clearTimeout(timer), resolve(m)) });
      });
    },
    request(method, params) {
      const id = nextId++;
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return this.waitFor((m) => m.id === id);
    },
  };
}

function setup() {
  const home = mkdtempSync(join(tmpdir(), "tg-home-"));
  const dataDir = mkdtempSync(join(tmpdir(), "tg-data-"));
  const mediaDir = mkdtempSync(join(tmpdir(), "tg-media-"));
  return { home, dataDir, mediaDir };
}

async function initialized(t, tg, config = {}, dirs = setup()) {
  const p = startPlugin(dirs.home);
  t.after(async () => {
    p.child.stdin.end();
    await p.exited;
  });
  const res = await p.request("initialize", {
    protocol_version: 1,
    openbee_version: "test",
    channel_id: "telegram",
    language: "en",
    bot_name: "Bot",
    config: { token: TOKEN, api_base_url: tg.url, max_media_size: 1024, ...config },
    data_dir: dirs.dataDir,
    media_dir: dirs.mediaDir,
  });
  return { p, res, dirs };
}

const user = { id: 789, is_bot: false, first_name: "Ada", last_name: "L", username: "ada" };
const group = { id: -100456, type: "supergroup", title: "Team" };

test("rejected token is a config error", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const { p, res } = await initialized(t, tg, { token: "999:bad" });
  assert.equal(res.error.code, -32001);
  assert.match(res.error.message, /rejected the bot token/);
  assert.equal(await p.exited, 1);
});

test("startup registers commands and dispatches topic messages", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const { p, res, dirs } = await initialized(t, tg);
  assert.deepEqual(res.result, { protocol_version: 1, capabilities: { buttons: true } });
  await tg.waitFor((c) => c.method === "setMyCommands" && c.body.language_code === "zh");
  const commands = tg.calls.filter((c) => c.method === "setMyCommands");
  assert.equal(commands.length, 2);
  assert.equal(commands[0].body.language_code, undefined);
  assert.deepEqual(
    commands[0].body.commands.map((c) => c.command),
    ["stop", "clear", "status", "list", "engine", "cancel"],
  );
  assert.equal(commands[1].body.commands[2].description, "查看上下文和运行中的任务");

  tg.files.set("files/big", Buffer.alloc(10));
  tg.push({
    update_id: 10,
    message: { message_id: 3, message_thread_id: 5, is_topic_message: true, date: 1700000000, chat: group, from: user, text: "hello" },
  });
  tg.push({
    update_id: 11,
    message: { message_id: 4, date: 1700000001, chat: group, from: user, caption: "see file", document: { file_id: "big", file_name: "a.txt" } },
  });
  tg.push({
    update_id: 12,
    message: { message_id: 5, date: 1700000002, chat: group, from: user, document: { file_id: "huge", file_name: "b.zip", file_size: 4096 } },
  });

  const first = await p.waitFor((m) => m.method === "inbound" && m.params.message_id === "10:3");
  assert.deepEqual(first.params, {
    chat_id: "-100456",
    sender_id: "789",
    session_scope: "5:789",
    message_id: "10:3",
    text: "hello",
    attachments: [],
    raw: JSON.stringify({ update_id: 10, message: { message_id: 3, chat: { id: -100456 }, message_thread_id: 5, is_topic_message: true } }),
    context: { chat_type: "supergroup", sender_name: "Ada L", chat_title: "Team", sender_username: "ada", message_thread_id: 5 },
    time: 1700000000000,
  });
  const typing = await tg.waitFor((c) => c.method === "sendChatAction");
  assert.deepEqual(typing.body, { chat_id: -100456, message_thread_id: 5, action: "typing" });

  const withFile = await p.waitFor((m) => m.method === "inbound" && m.params.message_id === "11:4");
  assert.equal(withFile.params.session_scope, "789");
  assert.equal(withFile.params.text, "see file");
  const [att] = withFile.params.attachments;
  assert.equal(att.type, "document");
  assert.equal(att.name, "a.txt");
  assert.equal(dirname(att.path), dirs.mediaDir);
  assert.match(att.path, /\.txt$/);
  assert.equal(readFileSync(att.path).length, 10);

  const tooBig = await p.waitFor((m) => m.method === "inbound" && m.params.message_id === "12:5");
  assert.deepEqual(tooBig.params.attachments, [{ type: "document", path: "", name: "b.zip" }]);
  assert.equal(tooBig.params.text, "");
});

test("group upgrades emit migrate_chat", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const { p } = await initialized(t, tg);
  tg.push({ update_id: 20, message: { message_id: 1, date: 1, chat: { id: -123, type: "group" }, from: user, migrate_to_chat_id: -100999 } });
  tg.push({ update_id: 21, message: { message_id: 1, date: 1, chat: { id: -100999, type: "supergroup" }, from: user, migrate_from_chat_id: -123 } });
  const first = await p.waitFor((m) => m.method === "migrate_chat");
  const second = await p.waitFor((m) => m.method === "migrate_chat" && m !== first);
  assert.deepEqual(first.params, { from_chat_id: "-123", to_chat_id: "-100999" });
  assert.deepEqual(second.params, { from_chat_id: "-123", to_chat_id: "-100999" });
});

test("auth code gates users and imports the built-in list", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const dirs = setup();
  const legacyDir = join(dirs.home, ".openbee", "telegram");
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(join(legacyDir, "authorized_users.json"), JSON.stringify(["111"]));
  const { p } = await initialized(t, tg, { auth_code: "s3cret" }, dirs);
  const chat = { id: 222, type: "private" };
  const stranger = { id: 222, is_bot: false, first_name: "Bob" };

  tg.push({ update_id: 30, message: { message_id: 1, date: 1, chat, from: stranger, text: "hi" } });
  tg.push({ update_id: 31, message: { message_id: 2, date: 1, chat, from: stranger, text: "hi again" } });
  tg.push({ update_id: 32, message: { message_id: 3, date: 1, chat, from: stranger, text: "/auth nope" } });
  tg.push({ update_id: 33, message: { message_id: 4, date: 1, chat, from: stranger, text: "/auth s3cret" } });
  tg.push({ update_id: 34, message: { message_id: 5, date: 1, chat, from: stranger, text: "now ok" } });
  tg.push({ update_id: 35, message: { message_id: 6, date: 1, chat: { id: 111, type: "private" }, from: { id: 111, is_bot: false, first_name: "Old" }, text: "legacy" } });

  await p.waitFor((m) => m.method === "inbound" && m.params.text === "now ok");
  await p.waitFor((m) => m.method === "inbound" && m.params.text === "legacy");
  const replies = tg.calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text);
  assert.deepEqual(replies, ["🔒 Unauthorized. Please use /auth <code> to authenticate.", "❌ Invalid authorization code.", "✅ Authorization successful."]);
  assert.deepEqual(JSON.parse(readFileSync(join(dirs.dataDir, "authorized_users.json"), "utf8")), ["111", "222"]);
});

test("send replies in topic, splits long text and uploads media", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const { p, dirs } = await initialized(t, tg);
  const file = join(dirs.mediaDir, "chart.png");
  writeFileSync(file, Buffer.from("PNG"));
  const raw = JSON.stringify({ update_id: 10, message: { message_id: 3, chat: { id: -100456 }, message_thread_id: 5, is_topic_message: true } });

  const res = await p.request("send", {
    session_key: "telegram:-100456:5:789",
    chat_id: "-100456",
    session_scope: "5:789",
    proactive: false,
    reply_to: { message_id: "10:3", raw },
    content: "a".repeat(5000),
    media: { path: file, name: "chart.png" },
  });
  assert.ok(res.result.platform_message_id);
  const texts = tg.calls.filter((c) => c.method === "sendMessage");
  assert.equal(texts.length, 2);
  assert.deepEqual(texts[0].body.reply_parameters, { message_id: 3, allow_sending_without_reply: true });
  assert.equal(texts[0].body.message_thread_id, 5);
  assert.equal(texts[1].body.reply_parameters, undefined);
  const photo = tg.calls.find((c) => c.method === "sendPhoto");
  assert.match(photo.body, /name="message_thread_id"\r\n\r\n5\r\n/);
  assert.doesNotMatch(photo.body, /reply_parameters/);
});

test("proactive send targets the session topic without quoting", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const { p } = await initialized(t, tg);
  await p.request("send", {
    session_key: "telegram:-100456:5:789",
    chat_id: "-100456",
    session_scope: "5:789",
    proactive: true,
    reply_to: { raw: JSON.stringify({ update_id: 1, message: { message_id: 9, chat: { id: -100456 } } }) },
    content: "scheduled result",
  });
  const sent = tg.calls.find((c) => c.method === "sendMessage");
  assert.deepEqual(sent.body, { chat_id: -100456, message_thread_id: 5, text: "scheduled result", parse_mode: "HTML" });
});

test("markdown is sent as Telegram HTML", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const { p } = await initialized(t, tg);
  await p.request("send", { session_key: "telegram:1:1", chat_id: "1", session_scope: "1", proactive: true, content: "**Done** <3\n- [x] tag" });
  const sent = tg.calls.find((c) => c.method === "sendMessage");
  assert.equal(sent.body.parse_mode, "HTML");
  assert.equal(sent.body.text, "<b>Done</b> &lt;3\n☑ tag");
});

test("text Telegram cannot parse is resent as plain text", async (t) => {
  const tg = await startFakeTelegram({
    sendMessage: (call) =>
      call.body.parse_mode ? { ok: false, error_code: 400, description: "Bad Request: can't parse entities: unexpected end tag" } : undefined,
  });
  t.after(() => tg.close());
  const { p } = await initialized(t, tg);
  const res = await p.request("send", { session_key: "telegram:1:1", chat_id: "1", session_scope: "1", proactive: true, content: "**a *b** c*" });
  assert.ok(res.result.platform_message_id);
  const sends = tg.calls.filter((c) => c.method === "sendMessage");
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[1].body, { chat_id: 1, text: "**a *b** c*" });
});

test("send follows a group migrated to a supergroup", async (t) => {
  let first = true;
  const tg = await startFakeTelegram({
    sendMessage: (call) => {
      if (call.body.chat_id === -123 && first) {
        first = false;
        return { ok: false, error_code: 400, description: "Bad Request: group chat was upgraded to a supergroup chat", parameters: { migrate_to_chat_id: -100999 } };
      }
      return undefined;
    },
  });
  t.after(() => tg.close());
  const { p } = await initialized(t, tg);
  const res = await p.request("send", { session_key: "telegram:-123:789", chat_id: "-123", session_scope: "789", proactive: true, content: "hi" });
  assert.ok(res.result);
  const note = await p.waitFor((m) => m.method === "migrate_chat");
  assert.deepEqual(note.params, { from_chat_id: "-123", to_chat_id: "-100999" });
  const sends = tg.calls.filter((c) => c.method === "sendMessage").map((c) => c.body.chat_id);
  assert.deepEqual(sends, [-123, -100999]);
});

test("photos Telegram rejects are sent as documents", async (t) => {
  const tg = await startFakeTelegram({ sendPhoto: () => ({ ok: false, error_code: 400, description: "Bad Request: PHOTO_INVALID_DIMENSIONS" }) });
  t.after(() => tg.close());
  const { p, dirs } = await initialized(t, tg);
  const file = join(dirs.mediaDir, "wide.png");
  writeFileSync(file, Buffer.from("PNG"));
  const res = await p.request("send", { session_key: "telegram:1:1", chat_id: "1", session_scope: "1", proactive: true, media: { path: file, name: "wide.png" } });
  assert.ok(res.result.platform_message_id);
  assert.ok(tg.calls.find((c) => c.method === "sendDocument"));
});

test("oversized outbound media fails the send", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const { p, dirs } = await initialized(t, tg);
  const file = join(dirs.mediaDir, "big.bin");
  writeFileSync(file, Buffer.alloc(2048));
  const res = await p.request("send", { session_key: "telegram:1:1", chat_id: "1", session_scope: "1", proactive: true, media: { path: file, name: "big.bin" } });
  assert.match(res.error.message, /file too large/);
});

const documentUpdate = (updateId, fileId, extra = {}) => ({
  update_id: updateId,
  message: { message_id: 1, date: 1700000000, chat: group, from: user, document: { file_id: fileId, file_name: "a.txt", ...extra } },
});
const inboundFor = (p, id) => p.waitFor((m) => m.method === "inbound" && m.params.message_id === id).then((m) => m.params);
const retryLogs = (p) => p.waitFor((m) => m.method === "log" && m.params.message === "attachment download failed, retrying");

test("a dropped file download is retried until the file arrives", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const { p } = await initialized(t, tg);
  tg.files.set("files/flaky", Buffer.from("payload"));
  tg.dropFile("files/flaky", 2);
  tg.push(documentUpdate(30, "flaky"));
  const msg = await inboundFor(p, "30:1");
  assert.equal(readFileSync(msg.attachments[0].path, "utf8"), "payload");
  assert.equal(tg.fileRequests.length, 3);
  assert.equal((await retryLogs(p)).params.level, "warn");
});

test("a failing getFile is retried", async (t) => {
  let failures = 1;
  const tg = await startFakeTelegram({
    getFile: () => (failures-- > 0 ? { ok: false, error_code: 502, description: "Bad Gateway" } : undefined),
  });
  t.after(() => tg.close());
  const { p } = await initialized(t, tg);
  tg.files.set("files/ok", Buffer.from("payload"));
  tg.push(documentUpdate(31, "ok"));
  const msg = await inboundFor(p, "31:1");
  assert.equal(readFileSync(msg.attachments[0].path, "utf8"), "payload");
  assert.equal(tg.calls.filter((c) => c.method === "getFile").length, 2);
});

test("a download that keeps failing stops after three attempts", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const { p } = await initialized(t, tg);
  tg.dropFile("files/down", 99);
  tg.push(documentUpdate(32, "down"));
  const msg = await inboundFor(p, "32:1");
  assert.deepEqual(msg.attachments, [{ type: "document", path: "", name: "a.txt" }]);
  assert.equal(tg.fileRequests.length, 3);
});

test("oversized files and rejected file ids are not retried", async (t) => {
  const tg = await startFakeTelegram({
    getFile: (call) => (call.body.file_id === "rejected" ? { ok: false, error_code: 400, description: "Bad Request: file is too big" } : undefined),
  });
  t.after(() => tg.close());
  const { p } = await initialized(t, tg);
  tg.files.set("files/big", Buffer.alloc(2048));
  tg.push(documentUpdate(33, "big"));
  tg.push(documentUpdate(34, "rejected"));
  assert.deepEqual((await inboundFor(p, "33:1")).attachments, [{ type: "document", path: "", name: "a.txt" }]);
  assert.deepEqual((await inboundFor(p, "34:1")).attachments, [{ type: "document", path: "", name: "a.txt" }]);
  assert.equal(tg.fileRequests.length, 1);
  assert.equal(tg.calls.filter((c) => c.method === "getFile" && c.body.file_id === "rejected").length, 1);
});

test("stopping the channel cancels a pending download retry", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const { p } = await initialized(t, tg);
  tg.dropFile("files/down", 99);
  tg.push(documentUpdate(35, "down"));
  await retryLogs(p);
  p.child.stdin.end();
  await p.exited;
  assert.equal(tg.fileRequests.length, 1);
});

const privateChat = { id: 789, type: "private" };
const stranger = { id: 555, is_bot: false, first_name: "Eve" };
const clearButtons = [
  { label: "Clear", text: "/clear", style: "danger" },
  { label: "Cancel", text: "/clear cancel" },
];

async function sendWithButtons(p, content = "Clear the session?", buttons = clearButtons) {
  const raw = JSON.stringify({ update_id: 1, message: { message_id: 7, chat: { id: 789 } } });
  const res = await p.request("send", {
    session_key: "telegram:789:789",
    chat_id: "789",
    session_scope: "789",
    proactive: false,
    reply_to: { message_id: "1:7", raw },
    content,
    buttons,
  });
  return Number(res.result.platform_message_id);
}

function click(tg, updateId, messageId, from, data, text = "Clear the session?", entities) {
  tg.push({
    update_id: updateId,
    callback_query: { id: `cq${updateId}`, from, data, message: { message_id: messageId, date: 1, chat: privateChat, text, entities } },
  });
}

test("group commands addressed to the bot lose the bot username", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const { p } = await initialized(t, tg);
  tg.push({ update_id: 40, message: { message_id: 1, date: 1, chat: group, from: user, text: "/status@test_bot" } });
  tg.push({ update_id: 41, message: { message_id: 2, date: 1, chat: group, from: user, text: "/status@other_bot" } });
  const mine = await p.waitFor((m) => m.method === "inbound" && m.params.message_id === "40:1");
  const other = await p.waitFor((m) => m.method === "inbound" && m.params.message_id === "41:2");
  assert.equal(mine.params.text, "/status");
  assert.equal(other.params.text, "/status@other_bot");
});

test("buttons go on the last message and are stored", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const { p, dirs } = await initialized(t, tg);
  const messageId = await sendWithButtons(p, "a".repeat(5000));
  const texts = tg.calls.filter((c) => c.method === "sendMessage");
  assert.equal(texts.length, 2);
  assert.equal(texts[0].body.reply_markup, undefined);
  assert.deepEqual(texts[1].body.reply_markup, {
    inline_keyboard: [[
      { text: "Clear", callback_data: "ob:0" },
      { text: "Cancel", callback_data: "ob:1" },
    ]],
  });
  const stored = JSON.parse(readFileSync(join(dirs.dataDir, "buttons.json"), "utf8"));
  assert.deepEqual(Object.keys(stored), [`789:${messageId}`]);
  assert.deepEqual(stored[`789:${messageId}`].texts, ["/clear", "/clear cancel"]);
  assert.equal(stored[`789:${messageId}`].scope, "789");
});

test("a click by the session owner sends the button text and closes the buttons", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const { p, dirs } = await initialized(t, tg);
  const messageId = await sendWithButtons(p);
  click(tg, 50, messageId, user, "ob:1");

  const inbound = await p.waitFor((m) => m.method === "inbound" && m.params.message_id === `button:789:${messageId}`);
  const { time, ...params } = inbound.params;
  assert.ok(time > 0);
  assert.deepEqual(params, {
    chat_id: "789",
    sender_id: "789",
    session_scope: "789",
    message_id: `button:789:${messageId}`,
    text: "/clear cancel",
    raw: JSON.stringify({ update_id: 50, message: { message_id: messageId, chat: { id: 789 } } }),
    context: { chat_type: "private", sender_name: "Ada L", sender_username: "ada" },
  });
  const answer = await tg.waitFor((c) => c.method === "answerCallbackQuery");
  assert.deepEqual(answer.body, { callback_query_id: "cq50" });
  const edit = await tg.waitFor((c) => c.method === "editMessageText");
  assert.deepEqual(edit.body, { chat_id: 789, message_id: messageId, text: "Clear the session?\n\n✓ Selected: Cancel" });
  assert.deepEqual(JSON.parse(readFileSync(join(dirs.dataDir, "buttons.json"), "utf8")), {});
});

test("a chosen button keeps the message formatting", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const { p } = await initialized(t, tg);
  const messageId = await sendWithButtons(p, "**Clear** the session?");
  const entities = [{ type: "bold", offset: 0, length: 5 }];
  click(tg, 55, messageId, user, "ob:0", "Clear the session?", entities);
  const edit = await tg.waitFor((c) => c.method === "editMessageText");
  assert.deepEqual(edit.body.entities, entities);
});

test("clicks by someone else are refused", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const { p } = await initialized(t, tg);
  const messageId = await sendWithButtons(p);
  click(tg, 60, messageId, stranger, "ob:0");
  const answer = await tg.waitFor((c) => c.method === "answerCallbackQuery");
  assert.deepEqual(answer.body, { callback_query_id: "cq60", text: "Only the person who asked can choose" });
  click(tg, 61, messageId, user, "ob:0");
  const inbound = await p.waitFor((m) => m.method === "inbound" && m.params.message_id === `button:789:${messageId}`);
  assert.equal(inbound.params.text, "/clear");
  await tg.waitFor((c) => c.method === "editMessageText");
  assert.equal(tg.calls.filter((c) => c.method === "answerCallbackQuery").length, 2);
});

test("unknown buttons expire and lose their keyboard", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const { p } = await initialized(t, tg);
  click(tg, 70, 99, user, "ob:0");
  const answer = await tg.waitFor((c) => c.method === "answerCallbackQuery");
  assert.deepEqual(answer.body, { callback_query_id: "cq70", text: "This button has expired" });
  const edit = await tg.waitFor((c) => c.method === "editMessageReplyMarkup");
  assert.deepEqual(edit.body, { chat_id: 789, message_id: 99, reply_markup: { inline_keyboard: [] } });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(p.child.exitCode, null);
});

test("stored buttons still work after a restart", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const dirs = setup();
  const first = await initialized(t, tg, {}, dirs);
  const messageId = await sendWithButtons(first.p);
  first.p.child.stdin.end();
  await first.p.exited;

  const { p } = await initialized(t, tg, {}, dirs);
  click(tg, 80, messageId, user, "ob:0");
  const inbound = await p.waitFor((m) => m.method === "inbound" && m.params.message_id === `button:789:${messageId}`);
  assert.equal(inbound.params.text, "/clear");
});

const botUser = { id: 42, is_bot: true, first_name: "Bot", username: "test_bot" };
const otherBot = { id: 7, is_bot: true, first_name: "Helper", username: "helper_bot" };

test("with observe_groups off every group message is dispatched", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const { p } = await initialized(t, tg);
  tg.push({ update_id: 90, message: { message_id: 1, date: 1, chat: group, from: user, text: "we should ship on friday" } });
  const inbound = await p.waitFor((m) => m.method === "inbound" && m.params.message_id === "90:1");
  assert.equal(inbound.params.text, "we should ship on friday");
  await tg.waitFor((c) => c.method === "sendChatAction");
  const res = await p.request("send", { session_key: "telegram:1:1", chat_id: "1", session_scope: "1", proactive: true, content: "x" });
  assert.ok(res.result);
  assert.equal(p.messages.filter((m) => m.method === "observe").length, 0);
});

test("with observe_groups on group messages not addressed to the bot are observed", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const { p } = await initialized(t, tg, { observe_groups: true, auth_code: "s3cret" });
  tg.files.set("files/pic", Buffer.from("JPG"));
  tg.push({
    update_id: 100,
    message: { message_id: 1, message_thread_id: 5, is_topic_message: true, date: 1761300000, chat: group, from: user, text: "we should ship on friday" },
  });
  tg.push({
    update_id: 101,
    message: { message_id: 2, date: 1761300001, chat: group, from: user, caption: "look", photo: [{ file_id: "pic", width: 1, height: 1 }] },
  });
  tg.push({ update_id: 102, message: { message_id: 3, date: 1761300002, chat: group, from: otherBot, text: "beep" } });
  tg.push({
    update_id: 103,
    message: { message_id: 4, date: 1761300003, chat: group, from: user, text: "hi @someone", entities: [{ type: "mention", offset: 3, length: 8 }] },
  });
  tg.push({ update_id: 104, message: { message_id: 5, date: 1761300004, chat: group, from: user, text: "/auth s3cret" } });
  tg.push({
    update_id: 105,
    message: { message_id: 6, date: 1761300005, chat: group, from: user, text: "@test_bot ship it?", entities: [{ type: "mention", offset: 0, length: 9 }] },
  });

  const addressed = await p.waitFor((m) => m.method === "inbound" && m.params.message_id === "105:6");
  assert.equal(addressed.params.text, "@test_bot ship it?");
  await tg.waitFor((c) => c.method === "sendChatAction");
  const observed = p.messages.filter((m) => m.method === "observe").map((m) => m.params);
  assert.deepEqual(observed, [
    {
      chat_id: "-100456",
      chat_name: "Team",
      sender_id: "789",
      sender_name: "Ada L",
      message_id: "100:1",
      text: "we should ship on friday",
      attachments: [],
      context: { chat_type: "supergroup", sender_username: "ada", message_thread_id: 5 },
      time: 1761300000000,
    },
    {
      chat_id: "-100456",
      chat_name: "Team",
      sender_id: "789",
      sender_name: "Ada L",
      message_id: "101:2",
      text: "look",
      attachments: [{ type: "image", path: "", name: "photo.jpg" }],
      context: { chat_type: "supergroup", sender_username: "ada" },
      time: 1761300001000,
    },
    {
      chat_id: "-100456",
      chat_name: "Team",
      sender_id: "789",
      sender_name: "Ada L",
      message_id: "103:4",
      text: "hi @someone",
      attachments: [],
      context: { chat_type: "supergroup", sender_username: "ada" },
      time: 1761300003000,
    },
  ]);
  assert.deepEqual(
    p.messages.filter((m) => m.method === "inbound").map((m) => m.params.message_id),
    ["105:6"],
  );
  assert.deepEqual(
    tg.calls.filter((c) => c.method === "sendMessage").map((c) => c.body.text),
    ["✅ Authorization successful."],
  );
  assert.equal(tg.calls.filter((c) => c.method === "getFile").length, 0);
  assert.equal(tg.fileRequests.length, 0);
  assert.deepEqual(
    tg.calls.filter((c) => c.method === "sendChatAction").map((c) => c.body),
    [{ chat_id: -100456, action: "typing" }],
  );
});

test("with observe_groups on messages addressed to the bot and private chats are dispatched", async (t) => {
  const tg = await startFakeTelegram();
  t.after(() => tg.close());
  const { p } = await initialized(t, tg, { observe_groups: true });
  tg.files.set("files/doc", Buffer.from("text"));
  const send = (update_id, message) => tg.push({ update_id, message: { message_id: 1, date: 1, chat: group, from: user, ...message } });
  send(110, { text: "hey @Test_Bot", entities: [{ type: "mention", offset: 4, length: 9 }] });
  send(111, { text: "hey Bot", entities: [{ type: "text_mention", offset: 4, length: 3, user: botUser }] });
  send(112, { text: "agreed", reply_to_message: { message_id: 9, date: 1, chat: group, from: botUser, text: "done" } });
  send(113, { text: "/status" });
  send(114, { caption: "@test_bot what is this", caption_entities: [{ type: "mention", offset: 0, length: 9 }], document: { file_id: "doc", file_name: "a.txt" } });
  send(115, { text: "@test_botty hi", entities: [{ type: "mention", offset: 0, length: 11 }] });
  send(116, {
    text: "in topic",
    message_thread_id: 9,
    is_topic_message: true,
    reply_to_message: { message_id: 9, date: 1, chat: group, from: botUser, forum_topic_created: { name: "Topic" } },
  });
  tg.push({ update_id: 117, message: { message_id: 1, date: 1, chat: { id: 789, type: "private" }, from: user, text: "just chatting" } });

  await p.waitFor((m) => m.method === "inbound" && m.params.message_id === "117:1");
  assert.deepEqual(
    p.messages.filter((m) => m.method === "inbound").map((m) => m.params.message_id),
    ["110:1", "111:1", "112:1", "113:1", "114:1", "117:1"],
  );
  assert.deepEqual(
    p.messages.filter((m) => m.method === "observe").map((m) => m.params.message_id),
    ["115:1", "116:1"],
  );
});
