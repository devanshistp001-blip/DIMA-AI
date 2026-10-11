const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { randomUUID } = require("node:crypto");
const { ConversationStore } = require("../conversation-store");

async function createStore(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dima-store-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return { directory, store: new ConversationStore(path.join(directory, "chats.json")) };
}

test("a missing conversation file initializes as an empty store", async (t) => {
  const { directory } = await createStore(t);
  const filePath = path.join(directory, "missing.json");
  const store = new ConversationStore(filePath);

  await store.initialize();

  assert.deepEqual(await store.list(), []);
  assert.deepEqual(JSON.parse(await fs.readFile(filePath, "utf8")), {
    version: 1,
    conversations: []
  });
  await assert.rejects(fs.access(path.join(directory, "backups")));
});

test("an empty existing conversation file is rejected and left untouched", async (t) => {
  const { directory } = await createStore(t);
  const filePath = path.join(directory, "empty.json");
  await fs.writeFile(filePath, "");
  const store = new ConversationStore(filePath);

  await assert.rejects(store.initialize(), {
    code: "DIMA_STORAGE_ERROR",
    message: /existing file was left untouched/i
  });
  assert.equal(await fs.readFile(filePath, "utf8"), "");
  await assert.rejects(fs.access(path.join(directory, "backups")));
});

test("malformed and structurally invalid conversation files are rejected without replacement", async (t) => {
  const { directory } = await createStore(t);
  const malformedContents = '{"version":1,"conversations":[';
  const malformedPath = path.join(directory, "malformed.json");
  await fs.writeFile(malformedPath, malformedContents);
  await assert.rejects(
    new ConversationStore(malformedPath).initialize(),
    { code: "DIMA_STORAGE_ERROR", message: /existing file was left untouched/i }
  );
  assert.equal(await fs.readFile(malformedPath, "utf8"), malformedContents);

  const invalidContents = JSON.stringify({ version: 1, conversations: [{ id: "bad", messages: "no" }] });
  const invalidPath = path.join(directory, "invalid.json");
  await fs.writeFile(invalidPath, invalidContents);
  await assert.rejects(
    new ConversationStore(invalidPath).initialize(),
    { code: "DIMA_STORAGE_ERROR", message: /existing file was left untouched/i }
  );
  assert.equal(await fs.readFile(invalidPath, "utf8"), invalidContents);
  await assert.rejects(fs.access(path.join(directory, "backups")));
});

test("valid conversation data loads and remains unchanged during initialization", async (t) => {
  const { directory } = await createStore(t);
  const filePath = path.join(directory, "valid.json");
  const conversation = {
    id: randomUUID(),
    title: "Saved chat",
    messages: [{
      id: randomUUID(),
      role: "user",
      content: "A saved message",
      createdAt: Date.now(),
      status: "complete"
    }],
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  const contents = `${JSON.stringify({ version: 1, conversations: [conversation] }, null, 2)}\n`;
  await fs.writeFile(filePath, contents);

  const store = new ConversationStore(filePath);
  await store.initialize();

  assert.equal((await store.get(conversation.id)).title, "Saved chat");
  assert.equal(await fs.readFile(filePath, "utf8"), contents);
  await assert.rejects(fs.access(path.join(directory, "backups")));
});

test("writes back up non-empty valid data and a backup can reopen the previous state", async (t) => {
  const { directory, store } = await createStore(t);
  const conversation = await store.create();
  await store.rename(conversation.id, "Before rename");
  const mainFile = path.join(directory, "chats.json");
  const beforeWrite = await fs.readFile(mainFile, "utf8");

  await store.rename(conversation.id, "After rename");

  const backupDirectory = path.join(directory, "backups");
  const backups = await fs.readdir(backupDirectory);
  assert.equal(backups.length, 2);
  assert.ok(backups.every((filename) =>
    /^conversations-\d{8}T\d{9}Z-[0-9a-f-]{36}\.json$/i.test(filename)
  ));
  const matchingBackup = await Promise.all(
    backups.map(async (filename) => ({
      filename,
      contents: await fs.readFile(path.join(backupDirectory, filename), "utf8")
    }))
  );
  const selectedBackup = matchingBackup.find((backup) => backup.contents === beforeWrite);
  assert.ok(selectedBackup);
  const verifiedBackupPath = path.join(backupDirectory, selectedBackup.filename);

  const restored = new ConversationStore(verifiedBackupPath);
  await restored.initialize();
  assert.equal((await restored.get(conversation.id)).title, "Before rename");
  assert.equal((await store.get(conversation.id)).title, "After rename");
});

test("valid empty stores are never added to the backup rotation", async (t) => {
  const { directory, store } = await createStore(t);
  await store.create();

  await assert.rejects(fs.access(path.join(directory, "backups")));
});

test("conversation backups retain only the ten newest snapshots", async (t) => {
  const { directory, store } = await createStore(t);
  const conversation = await store.create();
  for (let index = 0; index < 12; index += 1) {
    await store.rename(conversation.id, `Snapshot ${index}`);
  }

  const backups = await fs.readdir(path.join(directory, "backups"));
  assert.equal(backups.length, 10);
  assert.ok(backups.every((filename) => /^conversations-\d{8}T\d{9}Z-[0-9a-f-]{36}\.json$/i.test(filename)));
});

test("conversation messages and titles persist after reopening the store", async (t) => {
  const { directory, store } = await createStore(t);
  const conversation = await store.create();
  await store.addUserMessage(conversation.id, "message-1", "Help me learn JS", false);
  await store.addAssistantMessage(conversation.id, "message-1", "JavaScript is a language.");

  const reopened = new ConversationStore(path.join(directory, "chats.json"));
  const saved = await reopened.get(conversation.id);
  assert.equal(saved.title, "Help me learn JS");
  assert.deepEqual(saved.messages.map((message) => message.role), ["user", "assistant"]);
});

test("failed messages retry with the same ID and do not duplicate", async (t) => {
  const { store } = await createStore(t);
  const conversation = await store.create();
  await store.addUserMessage(conversation.id, "message-1", "Question", false);
  await store.markFailed(conversation.id, "message-1");

  const retry = await store.addUserMessage(conversation.id, "message-1", "Question", true);
  assert.equal(retry.kind, "ready");
  assert.equal(retry.messages.length, 1);

  await store.addAssistantMessage(conversation.id, "message-1", "Answer");
  assert.equal((await store.get(conversation.id)).messages.length, 2);
});

test("image-search mode survives store reloads and keeps retries on the image route", async (t) => {
  const { directory, store } = await createStore(t);
  const conversation = await store.create();
  await store.addUserMessage(conversation.id, "image-message", "car", false, true);

  const reopened = new ConversationStore(path.join(directory, "chats.json"));
  await reopened.initialize();
  assert.equal((await reopened.get(conversation.id)).messages[0].imageSearchMode, true);

  await reopened.markFailed(conversation.id, "image-message");
  const retry = await reopened.addUserMessage(
    conversation.id,
    "image-message",
    "car",
    true,
    true
  );
  assert.equal(retry.kind, "ready");
  assert.equal((await reopened.get(conversation.id)).messages[0].imageSearchMode, true);
});

test("permanently failed messages are not retryable and do not block a new message", async (t) => {
  const { store } = await createStore(t);
  const conversation = await store.create();
  await store.addUserMessage(conversation.id, "message-1", "Question", false);
  await store.markFailed(conversation.id, "message-1", false);

  assert.equal(
    (await store.addUserMessage(conversation.id, "message-1", "Question", true)).kind,
    "not_retryable"
  );
  assert.equal(
    (await store.addUserMessage(conversation.id, "message-2", "A new question", false)).kind,
    "ready"
  );
});

test("a provider retry delay is enforced before retrying a failed message", async (t) => {
  const { store } = await createStore(t);
  const conversation = await store.create();
  await store.addUserMessage(conversation.id, "message-1", "Question", false);
  await store.markFailed(conversation.id, "message-1", true, 60);

  const retry = await store.addUserMessage(conversation.id, "message-1", "Question", true);
  assert.equal(retry.kind, "retry_wait");
  assert.ok(retry.retryAfterSeconds > 0 && retry.retryAfterSeconds <= 60);
});

test("messages interrupted by a server restart are marked retryable", async (t) => {
  const { directory, store } = await createStore(t);
  const conversation = await store.create();
  await store.addUserMessage(conversation.id, "message-1", "Question", false);

  const reopened = new ConversationStore(path.join(directory, "chats.json"));
  assert.equal(await reopened.recoverPendingMessages(), 1);
  assert.equal((await reopened.get(conversation.id)).messages[0].status, "failed");
});

test("conversation rename, ordering, and delete persist", async (t) => {
  const { directory, store } = await createStore(t);
  const first = await store.create();
  const second = await store.create();

  assert.ok(await store.rename(first.id, "Renamed"));
  const listed = await store.list();
  assert.deepEqual(new Set(listed.map((item) => item.id)), new Set([first.id, second.id]));
  assert.equal(listed.find((item) => item.id === first.id).title, "Renamed");
  assert.equal(await store.delete(first.id), true);

  const reopened = new ConversationStore(path.join(directory, "chats.json"));
  assert.equal(await reopened.get(first.id), null);
  assert.equal((await reopened.get(second.id)).title, "New chat");
});
