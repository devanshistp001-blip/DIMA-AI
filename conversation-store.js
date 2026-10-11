const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const EMPTY_STATE = { version: 1, conversations: [] };
const MAX_BACKUPS = 10;
const BACKUP_FILE_PATTERN = /^conversations-\d{8}T\d{9}Z-[0-9a-f-]{36}\.json$/i;

class ConversationStoreError extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = "ConversationStoreError";
    this.code = "DIMA_STORAGE_ERROR";
  }
}

function clone(value) {
  return structuredClone(value);
}

function validateState(state) {
  if (
    !state ||
    state.version !== 1 ||
    !Array.isArray(state.conversations) ||
    state.conversations.some(
      (conversation) =>
        !conversation ||
        typeof conversation.id !== "string" ||
        !conversation.id ||
        typeof conversation.title !== "string" ||
        !Array.isArray(conversation.messages) ||
        !Number.isFinite(conversation.createdAt) ||
        !Number.isFinite(conversation.updatedAt) ||
        conversation.messages.some(
          (message) =>
            !message ||
            !["user", "assistant"].includes(message.role) ||
            typeof message.id !== "string" ||
            typeof message.content !== "string" ||
            !Number.isFinite(message.createdAt)
        )
    )
  ) {
    throw new Error("Conversation data has an unsupported or invalid format.");
  }
}

class ConversationStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.state = null;
    this.initializing = null;
    this.writeQueue = Promise.resolve();
  }

  async initialize() {
    if (!this.initializing) this.initializing = this.load();
    await this.initializing;
  }

  async recoverPendingMessages() {
    return this.transact((state) => {
      let recovered = 0;
      for (const conversation of state.conversations) {
        for (const message of conversation.messages) {
          if (message.role === "user" && message.status === "pending") {
            message.status = "failed";
            conversation.updatedAt = Date.now();
            recovered += 1;
          }
        }
      }
      return recovered;
    });
  }

  async load() {
    try {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    } catch (error) {
      throw new ConversationStoreError(
        `Unable to prepare conversation storage: ${error.message}`,
        error
      );
    }
    try {
      const contents = await fs.readFile(this.filePath, "utf8");
      const data = JSON.parse(contents);
      validateState(data);
      this.state = data;
    } catch (error) {
      if (error.code === "ENOENT") {
        this.state = clone(EMPTY_STATE);
        await this.write(this.state);
        return;
      }
      throw new ConversationStoreError(
        `Unable to load conversation data at "${this.filePath}". The existing file was left untouched: ${error.message}`,
        error
      );
    }
  }

  async write(state) {
    let currentContents = null;
    let currentState = null;
    try {
      currentContents = await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw new ConversationStoreError(
          `Unable to read existing conversation data before saving: ${error.message}`,
          error
        );
      }
    }

    if (currentContents !== null) {
      try {
        currentState = JSON.parse(currentContents);
        validateState(currentState);
      } catch (error) {
        throw new ConversationStoreError(
          `Refusing to overwrite invalid conversation data at "${this.filePath}". The original file was left untouched: ${error.message}`,
          error
        );
      }
      if (this.state && JSON.stringify(currentState) !== JSON.stringify(this.state)) {
        throw new ConversationStoreError(
          `Conversation data at "${this.filePath}" changed outside this process. The newer file was left untouched.`
        );
      }
      if (currentState.conversations.length > 0) {
        await this.createBackup(currentContents);
      }
    }

    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, {
        encoding: "utf8",
        flag: "wx"
      });
      await fs.rename(temporaryPath, this.filePath);
    } catch (error) {
      try {
        await fs.rm(temporaryPath, { force: true });
      } catch (cleanupError) {
        console.error("Unable to remove an incomplete conversation temp file:", cleanupError.message);
      }
      throw new ConversationStoreError(
        `Unable to safely save conversation data at "${this.filePath}": ${error.message}`,
        error
      );
    }
    await this.pruneBackups();
  }

  async createBackup(contents) {
    const backupDirectory = path.join(path.dirname(this.filePath), "backups");
    const timestamp = new Date().toISOString().replace(/[-:.]/g, "");
    const backupPath = path.join(
      backupDirectory,
      `conversations-${timestamp}-${randomUUID()}.json`
    );
    const temporaryPath = `${backupPath}.${process.pid}.tmp`;
    try {
      await fs.mkdir(backupDirectory, { recursive: true });
      await fs.writeFile(temporaryPath, contents, { encoding: "utf8", flag: "wx" });
      await fs.rename(temporaryPath, backupPath);
    } catch (error) {
      try {
        await fs.rm(temporaryPath, { force: true });
      } catch (cleanupError) {
        console.error("Unable to remove an incomplete conversation backup:", cleanupError.message);
      }
      throw new ConversationStoreError(
        `Unable to back up existing conversation data. The original file was not changed: ${error.message}`,
        error
      );
    }
  }

  async pruneBackups() {
    const backupDirectory = path.join(path.dirname(this.filePath), "backups");
    let entries;
    try {
      entries = await fs.readdir(backupDirectory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      console.warn("Unable to list conversation backups:", error.message);
      return;
    }
    const backups = entries
      .filter((entry) => entry.isFile() && BACKUP_FILE_PATTERN.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .reverse();
    for (const filename of backups.slice(MAX_BACKUPS)) {
      try {
        await fs.rm(path.join(backupDirectory, filename));
      } catch (error) {
        console.warn(`Unable to prune old conversation backup "${filename}":`, error.message);
      }
    }
  }

  enqueue(operation) {
    const result = this.writeQueue.then(async () => {
      await this.initialize();
      return operation();
    });
    this.writeQueue = result.catch(() => {});
    return result;
  }

  transact(operation) {
    return this.enqueue(async () => {
      const nextState = clone(this.state);
      const result = operation(nextState);
      await this.write(nextState);
      this.state = nextState;
      return clone(result);
    });
  }

  list() {
    return this.enqueue(() =>
      clone(
        this.state.conversations
          .slice()
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map((conversation) => ({
            id: conversation.id,
            title: conversation.title,
            preview: conversation.messages.at(-1)?.content.slice(0, 120) || "",
            messageCount: conversation.messages.length,
            createdAt: conversation.createdAt,
            updatedAt: conversation.updatedAt
          }))
      )
    );
  }

  get(id) {
    return this.enqueue(() =>
      clone(this.state.conversations.find((item) => item.id === id) || null)
    );
  }

  create() {
    const now = Date.now();
    const conversation = {
      id: randomUUID(),
      title: "New chat",
      messages: [],
      createdAt: now,
      updatedAt: now
    };
    return this.transact((state) => {
      state.conversations.push(conversation);
      return conversation;
    });
  }

  rename(id, title) {
    return this.transact((state) => {
      const conversation = state.conversations.find((item) => item.id === id);
      if (!conversation) return null;
      conversation.title = title;
      conversation.updatedAt = Date.now();
      return conversation;
    });
  }

  delete(id) {
    return this.transact((state) => {
      const index = state.conversations.findIndex((item) => item.id === id);
      if (index === -1) return false;
      state.conversations.splice(index, 1);
      return true;
    });
  }

  addUserMessage(conversationId, messageId, content, retry, imageSearchMode = false) {
    return this.transact((state) => {
      const conversation = state.conversations.find(
        (item) => item.id === conversationId
      );
      if (!conversation) return { kind: "not_found" };

      const existing = conversation.messages.find(
        (message) => message.id === messageId
      );
      if (existing) {
        if (
          existing.role !== "user" ||
          existing.content !== content ||
          Boolean(existing.imageSearchMode) !== imageSearchMode
        ) {
          return { kind: "conflict" };
        }

        const reply = conversation.messages.find(
          (message) =>
            message.role === "assistant" && message.replyTo === messageId
        );
        if (reply) return { kind: "complete", reply: clone(reply) };

        if (existing.status === "pending") return { kind: "pending" };
        if (existing.status === "failed" && retry) {
          if (existing.retryable === false) return { kind: "not_retryable" };
          const retryAfterMs = (existing.retryAfterAt || 0) - Date.now();
          if (retryAfterMs > 0) {
            return { kind: "retry_wait", retryAfterSeconds: Math.ceil(retryAfterMs / 1000) };
          }
          existing.status = "pending";
          delete existing.retryAfterAt;
          conversation.updatedAt = Date.now();
          return { kind: "ready", messages: conversation.messages };
        }
        return { kind: "retry_required" };
      }

      const lastMessage = conversation.messages.at(-1);
      if (
        lastMessage &&
        lastMessage.role !== "assistant" &&
        !(lastMessage.role === "user" &&
          lastMessage.status === "failed" &&
          lastMessage.retryable === false)
      ) {
        return { kind: "retry_required" };
      }

      conversation.messages.push({
        id: messageId,
        role: "user",
        content,
        createdAt: Date.now(),
        status: "pending",
        ...(imageSearchMode ? { imageSearchMode: true } : {})
      });
      if (conversation.title === "New chat") {
        conversation.title = content.split(/\s+/).slice(0, 8).join(" ").slice(0, 60);
      }
      conversation.updatedAt = Date.now();
      return { kind: "ready", messages: conversation.messages };
    });
  }

  markFailed(conversationId, messageId, retryable = true, retryAfterSeconds = null) {
    return this.transact((state) => {
      const conversation = state.conversations.find(
        (item) => item.id === conversationId
      );
      const message = conversation?.messages.find(
        (item) => item.id === messageId && item.role === "user"
      );
      if (!message) return false;
      message.status = "failed";
      message.retryable = retryable;
      if (retryable && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
        message.retryAfterAt = Date.now() + retryAfterSeconds * 1000;
      } else {
        delete message.retryAfterAt;
      }
      conversation.updatedAt = Date.now();
      return true;
    });
  }

  addAssistantMessage(conversationId, messageId, content, metadata = {}) {
    return this.transact((state) => {
      const conversation = state.conversations.find(
        (item) => item.id === conversationId
      );
      if (!conversation) return null;

      const previousReply = conversation.messages.find(
        (message) =>
          message.role === "assistant" && message.replyTo === messageId
      );
      if (previousReply) return previousReply;

      const userMessage = conversation.messages.find(
        (message) => message.id === messageId && message.role === "user"
      );
      if (!userMessage) return null;

      const reply = {
        id: randomUUID(),
        role: "assistant",
        content,
        createdAt: Date.now(),
        replyTo: messageId,
        ...(metadata.image ? { image: metadata.image } : {})
      };
      userMessage.status = "complete";
      conversation.messages.push(reply);
      conversation.updatedAt = Date.now();
      return reply;
    });
  }
}

module.exports = { ConversationStore, ConversationStoreError };
