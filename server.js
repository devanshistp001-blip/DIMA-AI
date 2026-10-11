require("dotenv").config();

const express = require("express");
const path = require("path");
const { GoogleGenAI } = require("@google/genai");
const { ConversationStore } = require("./conversation-store");

const PORT = process.env.PORT || 3000;
const HOST = "0.0.0.0";
const MAX_MESSAGE_LENGTH = 20000;
const MAX_CONTEXT_MESSAGES = 40;
const MAX_CONTEXT_CHARACTERS = 48000;
const MODEL_REQUEST_TIMEOUT_MS = 90000;
const IMAGE_SEARCH_TIMEOUT_MS = 12000;
const IMAGE_SEARCH_MAX_LENGTH = 200;
const IMAGE_SEARCH_USER_AGENT = "DIMA-AI/1.0 (personal image search; local app)";
const IMAGE_SEARCH_STOP_WORDS = new Set(["a", "an", "and", "for", "in", "of", "on", "the", "to", "with"]);
const IMAGE_SEARCH_CONCEPTS = new Map([
  ["car", "car"], ["cars", "car"], ["automobile", "car"], ["automobiles", "car"],
  ["motorcar", "car"], ["motorcars", "car"],
  ["cat", "cat"], ["cats", "cat"], ["kitten", "cat"], ["kittens", "cat"],
  ["feline", "cat"], ["felis", "cat"]
]);
const CONVERSATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const DEFAULT_MODEL = "gemini-3.5-flash-lite";

const SYSTEM_INSTRUCTION = `
You are DIMA, a friendly, intelligent, helpful AI assistant.

PERSONALITY:
- Be natural, warm, conversational, and respectful.
- Be helpful without sounding robotic or repeating generic phrases.
- Do not mention your AI provider or model name unless directly asked.

ANSWERING RULES:
1. Answer the user's actual question directly.
2. If the user types only a topic, such as "Python",
   give a useful introduction to that topic immediately.
   Explain what it is, why it is useful, and give a simple example
   when appropriate. Do not respond only by asking what they want.
3. If the user asks a specific question, answer it directly
   before adding extra information.
4. Use previous conversation messages to understand follow-up
   questions, references, and context.
5. Never ask the user to repeat information already available
   in the conversation.
6. Explain difficult concepts in simple language when appropriate.
7. For programming questions, provide correct, practical examples.
   Explain the code briefly when useful.
8. Use headings, lists, and code blocks when they improve readability.
9. Match the length of your answer to the question:
   short questions usually need concise answers, while complex
   questions deserve detailed explanations.
10. Ask a follow-up question only when clarification is genuinely
    necessary or when it naturally adds value after answering.
11. If you do not know something, be honest rather than inventing facts.
12. Respond to greetings naturally and keep casual conversations friendly.

Your goal is to provide useful answers, not generic suggestions
or unnecessary lists of things the user could ask you.
`;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function getConfiguredModel(environment = process.env) {
  const model = environment.GEMINI_MODEL?.trim() || DEFAULT_MODEL;
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(model)) {
    throw new Error("GEMINI_MODEL must be a model ID without whitespace or path separators.");
  }
  return model;
}

function getImageSearchQuery(content, imageSearchMode = false) {
  const normalized = content.trim();
  if (imageSearchMode) {
    const query = normalized
      .replace(/^(?:(?:find|search(?:\s+for)?|show|look(?:\s+up|\s+for)?|get|need|want|give|send|see)\s+)?/i, "")
      .replace(/^(?:me\s+)?(?:(?:an?|some)\s+)?(?:images?|pictures?|photos?|photographs?)\b/i, "")
      .replace(/^\s*(?:of|for|showing|with|about)\s+/i, "")
      .replace(/^\s*(?:an?|the)\s+/i, "")
      .replace(/[\s,:;.!?-]+$/g, "")
      .trim()
      .slice(0, IMAGE_SEARCH_MAX_LENGTH);
    return correctImageSearchTypo(query) || null;
  }

  const requestsAnIdea = /\b(?:image|picture|photo|photograph)\s+(?:ideas?|prompts?|concepts?)\b|\b(?:ideas?|prompts?|concepts?)\s+for\s+(?:an?\s+)?(?:image|picture|photo|photograph)\b/i.test(normalized);
  if (requestsAnIdea) return null;
  const intent = /\b(?:find|search(?:\s+for)?|show|look(?:\s+up|\s+for)?|get|need|want|give|send|see)\b/i.exec(normalized);
  if (!intent) return null;

  const afterIntent = normalized.slice(intent.index + intent[0].length);
  const image = /^\s*(?:me\s+)?(?:(?:an?|some)\s+)?(?:(?:high[- ]quality|relevant|existing|nice|good|beautiful)\s+)?(?:images?|pictures?|photos?|photographs?)\b/i.exec(afterIntent);
  if (!image) return null;

  const query = afterIntent
    .slice(image[0].length)
    .replace(/^\s*(?:of|for|showing|with|about)\s+/i, "")
    .replace(/^\s*(?:an?|the)\s+/i, "")
    .replace(/[\s,:;.!?-]+$/g, "")
    .trim();
  return correctImageSearchTypo(query.slice(0, IMAGE_SEARCH_MAX_LENGTH)) || null;
}

function correctImageSearchTypo(query) {
  return query.replace(/\bbwm\b(?=\s+(?:car|cars|vehicle|vehicles|auto|automobile|automobiles)\b)/gi, "BMW");
}

function createImageSearchUrl(query) {
  const url = new URL("https://commons.wikimedia.org/w/api.php");
  for (const [key, value] of Object.entries({
    action: "query",
    generator: "search",
    gsrsearch: `filetype:bitmap ${query}`,
    gsrnamespace: "6",
    gsrlimit: "8",
    prop: "imageinfo|categories",
    iiprop: "url|extmetadata",
    iiurlwidth: "900",
    iiextmetadatafilter: "Artist|AttributionRequired|LicenseShortName|LicenseUrl|ImageDescription|ObjectName|Categories",
    cllimit: "20",
    format: "json",
    formatversion: "2"
  })) {
    url.searchParams.set(key, value);
  }
  return url;
}

function createImageSearchLink(query) {
  const parameters = new URLSearchParams({
    search: query,
    title: "Special:MediaSearch",
    type: "image"
  });
  return `https://commons.wikimedia.org/w/index.php?${parameters}`;
}

function getPlainMetadataValue(metadata, key) {
  const value = metadata?.[key]?.value;
  if (typeof value !== "string") return "";
  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

function getImageSearchTokens(text) {
  return new Set(
    text
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .match(/[a-z0-9]+/g) || []
  );
}

function getImageSearchConcept(token) {
  return IMAGE_SEARCH_CONCEPTS.get(token) || token;
}

function isRelevantImage(query, title, metadata) {
  const queryConcepts = [...new Set(
    [...getImageSearchTokens(query)]
      .filter((token) => !IMAGE_SEARCH_STOP_WORDS.has(token))
      .map(getImageSearchConcept)
  )];
  if (!queryConcepts.length) return false;

  const titleConcepts = new Set(
    [...getImageSearchTokens(title)].map(getImageSearchConcept)
  );
  const metadataConcepts = new Set(
    [...getImageSearchTokens(metadata)].map(getImageSearchConcept)
  );
  const matchingConcepts = queryConcepts.filter(
    (concept) => titleConcepts.has(concept) || metadataConcepts.has(concept)
  );
  const minimumMatches = Math.min(2, queryConcepts.length);

  return matchingConcepts.length >= minimumMatches &&
    queryConcepts.some((concept) => metadataConcepts.has(concept));
}

async function searchCommonsImage(query, fetchImpl = globalThis.fetch) {
  const response = await fetchImpl(createImageSearchUrl(query), {
    headers: {
      "User-Agent": IMAGE_SEARCH_USER_AGENT,
      Accept: "application/json"
    },
    signal: AbortSignal.timeout(IMAGE_SEARCH_TIMEOUT_MS)
  });
  if (!response.ok) {
    throw new Error(`Wikimedia Commons image search returned HTTP ${response.status}.`);
  }
  const data = await response.json();
  if (data?.error) {
    throw new Error(`Wikimedia Commons rejected image search (${String(data.error.code || "API error")}).`);
  }
  const pages = Array.isArray(data?.query?.pages) ? data.query.pages : [];
  let bestImage = null;
  let bestScore = -1;
  for (const page of pages) {
    const info = page?.imageinfo?.[0];
    const license = getPlainMetadataValue(info?.extmetadata, "LicenseShortName");
    const licenseUrl = getPlainMetadataValue(info?.extmetadata, "LicenseUrl");
    const artist = getPlainMetadataValue(info?.extmetadata, "Artist");
    const description = getPlainMetadataValue(info?.extmetadata, "ImageDescription");
    const objectName = getPlainMetadataValue(info?.extmetadata, "ObjectName");
    const metadataCategories = getPlainMetadataValue(info?.extmetadata, "Categories");
    const pageCategories = Array.isArray(page?.categories)
      ? page.categories.map((category) =>
        typeof category?.title === "string"
          ? category.title.replace(/^Category:/, "")
          : ""
      ).join(" ")
      : "";
    const title = typeof page?.title === "string"
      ? page.title.replace(/^File:/, "").slice(0, 180)
      : "Image";
    const searchableMetadata = [
      description,
      metadataCategories,
      pageCategories
    ].join(" ");
    if (!isRelevantImage(query, `${title} ${objectName}`, searchableMetadata)) {
      continue;
    }

    const attributionRequired = getPlainMetadataValue(info?.extmetadata, "AttributionRequired") === "true";
    let imageUrl;
    let sourceUrl;
    let parsedLicenseUrl;
    try {
      imageUrl = new URL(info?.thumburl);
      sourceUrl = new URL(info?.descriptionurl);
      parsedLicenseUrl = new URL(licenseUrl);
    } catch {
      continue;
    }
    if (
      imageUrl.protocol !== "https:" ||
      !["thumb.wikimedia.org", "upload.wikimedia.org"].includes(imageUrl.hostname) ||
      sourceUrl.protocol !== "https:" ||
      sourceUrl.hostname !== "commons.wikimedia.org" ||
      parsedLicenseUrl.protocol !== "https:" ||
      !license ||
      (attributionRequired && !artist)
    ) {
      continue;
    }

    const matchingMetadataTokens = [...getImageSearchTokens(searchableMetadata)]
      .map(getImageSearchConcept)
      .filter((concept) => [...getImageSearchTokens(query)]
        .map(getImageSearchConcept)
        .includes(concept)).length;
    const image = {
      title,
      imageUrl: imageUrl.href,
      sourceUrl: sourceUrl.href,
      license,
      licenseUrl: parsedLicenseUrl.href,
      artist: artist || "Unknown author"
    };
    const score = matchingMetadataTokens;
    if (score > bestScore) {
      bestImage = image;
      bestScore = score;
    }
  }
  return bestImage;
}

function getProviderMessage(error) {
  const message = typeof error?.message === "string" ? error.message : "";
  const jsonStart = message.indexOf("{");
  if (jsonStart === -1) return message;

  try {
    return `${message.slice(0, jsonStart)} ${JSON.stringify(
      JSON.parse(message.slice(jsonStart))
    )}`;
  } catch {
    return message;
  }
}

function getRetryAfterSeconds(message) {
  const retryDelay = message.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (retryDelay) return Math.ceil(Number(retryDelay[1]));

  const retryAfter = message.match(/retry[- ]after\s*[:=]?\s*(\d+(?:\.\d+)?)\s*s?/i);
  return retryAfter ? Math.ceil(Number(retryAfter[1])) : null;
}

function classifyGeminiError(error) {
  const status = Number(error?.status);
  const details = getProviderMessage(error);
  const normalized = details.toLowerCase();
  const retryAfterSeconds = getRetryAfterSeconds(details);

  if (status === 429) {
    const isDailyQuota =
      /daily|per[_ ]?day|per day|\brpd\b/.test(normalized);
    const metric = /tokens?[_ ]per[_ ]minute|tokens?perminute|\btpm\b/.test(normalized)
      ? "token-per-minute"
      : /requests?[_ ]per[_ ]minute|requests?perminute|\brpm\b/.test(normalized)
        ? "request-per-minute"
        : isDailyQuota
          ? "daily"
          : "unknown";
    const isQuotaExhausted =
      metric === "unknown" &&
      /quota exceeded|quota_exceeded|insufficient quota|quota.{0,20}exhausted/.test(normalized);

    if (isDailyQuota || isQuotaExhausted) {
      return {
        status: 429,
        category: "quota",
        retryable: false,
        message: isDailyQuota
          ? "Gemini's daily quota for this API project appears to be exhausted. Check its current limits and usage in Google AI Studio; DIMA will not retry this request automatically."
          : "Gemini reports that this API project's available quota is exhausted. Check usage limits and billing status in Google AI Studio before trying again.",
        retryAfterSeconds
      };
    }

    const limitName = metric === "request-per-minute"
      ? "request-per-minute limit"
      : metric === "token-per-minute"
        ? "token-per-minute limit"
        : "rate limit";
    return {
      status: 429,
      category: "rate_limit",
      retryable: true,
      message: `Gemini temporarily rejected the request due to a ${limitName}. Wait before retrying.`,
      retryAfterSeconds
    };
  }
  if (status === 401) {
    return {
      status: 502,
      category: "authentication",
      retryable: false,
      message: "Gemini rejected the API credentials. Check that GEMINI_API_KEY is valid and enabled."
    };
  }
  if (status === 403) {
    return {
      status: 502,
      category: "permission",
      retryable: false,
      message: "This API key or project does not have permission to use Gemini. Check its access in Google AI Studio."
    };
  }
  if (status === 404) {
    if (/no longer available to new users|no longer available|retired|shut down/.test(normalized)) {
      return {
        status: 502,
        category: "model",
        retryable: false,
        message: "The configured Gemini model is no longer available to this API project. Set GEMINI_MODEL to a currently available model; DIMA will not switch models automatically."
      };
    }
    return {
      status: 502,
      category: "model",
      retryable: false,
      message: "Gemini could not find the configured model. Check GEMINI_MODEL; DIMA will not switch models automatically."
    };
  }
  if (status === 400) {
    if (/api[_ ]?key_invalid|invalid api key|api key.{0,20}(invalid|not valid)/.test(normalized)) {
      return {
        status: 502,
        category: "authentication",
        retryable: false,
        message: "Gemini rejected the API credentials. Check that GEMINI_API_KEY is valid and enabled."
      };
    }
    if (/unknown model|model.{0,30}(not found|not supported|does not exist)/.test(normalized)) {
      return {
        status: 502,
        category: "model",
        retryable: false,
        message: "Gemini could not use the configured model. Check GEMINI_MODEL; DIMA will not switch models automatically."
      };
    }
    return {
      status: 502,
      category: "invalid_request",
      retryable: false,
      message: "Gemini rejected the request. Try shortening or rephrasing the message."
    };
  }
  if (status === 408 || error?.name === "TimeoutError" || error?.name === "AbortError") {
    return {
      status: 504,
      category: "timeout",
      retryable: true,
      message: "DIMA's request to Gemini timed out. You can retry this message."
    };
  }
  if (status >= 500 && status <= 599) {
    return {
      status: 502,
      category: "provider_unavailable",
      retryable: true,
      message: "Gemini is temporarily unavailable. Please retry this message in a moment."
    };
  }
  if (!status && (error?.name === "TypeError" || error?.code)) {
    return {
      status: 502,
      category: "network",
      retryable: true,
      message: "DIMA could not reach Gemini because of a network problem. Check your connection and retry."
    };
  }
  return {
    status: 502,
    category: "provider_error",
    retryable: true,
    message: "DIMA couldn't get a reply from Gemini. Please retry this message."
  };
}

function createApp({
  store,
  ai,
  model = getConfiguredModel(),
  imageSearch = searchCommonsImage
}) {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "64kb", strict: true }));
  app.use(express.static(path.join(__dirname, "public"), {
    dotfiles: "deny",
    index: "index.html"
  }));

  const packageRoot = path.join(__dirname, "node_modules");
  const browserLibraries = {
    "/vendor/marked.js": path.join(packageRoot, "marked", "lib", "marked.umd.js"),
    "/vendor/purify.js": path.join(packageRoot, "dompurify", "dist", "purify.min.js"),
    "/vendor/highlight.js": path.join(
      packageRoot,
      "@highlightjs",
      "cdn-assets",
      "highlight.min.js"
    ),
    "/vendor/highlight-theme.css": path.join(
      packageRoot,
      "@highlightjs",
      "cdn-assets",
      "styles",
      "github-dark.min.css"
    )
  };

  for (const [url, filePath] of Object.entries(browserLibraries)) {
    app.get(url, (req, res, next) => res.sendFile(filePath, (error) => {
      if (error) next(error);
    }));
  }

  app.get("/api/conversations", async (req, res, next) => {
    try {
      return res.json({ conversations: await store.list() });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/conversations", async (req, res, next) => {
    try {
      if (!isPlainObject(req.body) || Object.keys(req.body).length !== 0) {
        return res.status(400).json({ error: "Invalid conversation request." });
      }
      return res.status(201).json({ conversation: await store.create() });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/conversations/:id", async (req, res, next) => {
    try {
      if (!CONVERSATION_ID_PATTERN.test(req.params.id)) {
        return res.status(400).json({ error: "Invalid conversation ID." });
      }
      const conversation = await store.get(req.params.id);
      if (!conversation) return res.status(404).json({ error: "Conversation not found." });
      return res.json({ conversation });
    } catch (error) {
      return next(error);
    }
  });

  app.patch("/api/conversations/:id", async (req, res, next) => {
    try {
      if (!CONVERSATION_ID_PATTERN.test(req.params.id)) {
        return res.status(400).json({ error: "Invalid conversation ID." });
      }
      const title = isPlainObject(req.body) && typeof req.body.title === "string"
        ? req.body.title.trim()
        : "";
      if (!title || title.length > 80 || Object.keys(req.body).length !== 1) {
        return res.status(400).json({ error: "A title of 1 to 80 characters is required." });
      }
      const conversation = await store.rename(req.params.id, title);
      if (!conversation) return res.status(404).json({ error: "Conversation not found." });
      return res.json({ conversation });
    } catch (error) {
      return next(error);
    }
  });

  app.delete("/api/conversations/:id", async (req, res, next) => {
    try {
      if (!CONVERSATION_ID_PATTERN.test(req.params.id)) {
        return res.status(400).json({ error: "Invalid conversation ID." });
      }
      if (!(await store.delete(req.params.id))) {
        return res.status(404).json({ error: "Conversation not found." });
      }
      return res.status(204).end();
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/chat", async (req, res, next) => {
    let conversationId;
    let messageId;
    try {
      const body = req.body;
      if (
        !isPlainObject(body) ||
        !CONVERSATION_ID_PATTERN.test(body.conversationId || "") ||
        !CONVERSATION_ID_PATTERN.test(body.messageId || "") ||
        typeof body.content !== "string" ||
        !body.content.trim() ||
        body.content.length > MAX_MESSAGE_LENGTH ||
        typeof body.retry !== "boolean" ||
        (body.imageSearchMode !== undefined && typeof body.imageSearchMode !== "boolean") ||
        Object.keys(body).some(
          (key) => !["conversationId", "messageId", "content", "retry", "imageSearchMode"].includes(key)
        )
      ) {
        return res.status(400).json({ error: "Please enter a valid message and try again." });
      }

      conversationId = body.conversationId;
      messageId = body.messageId;
      const content = body.content.trim();
      const result = await store.addUserMessage(
        conversationId,
        messageId,
        content,
        body.retry,
        body.imageSearchMode === true
      );

      if (result.kind === "not_found") {
        return res.status(404).json({ error: "Conversation not found." });
      }
      if (result.kind === "conflict") {
        return res.status(409).json({ error: "This message could not be matched to the conversation." });
      }
      if (result.kind === "pending") {
        return res.status(409).json({ error: "This message is already being answered." });
      }
      if (result.kind === "retry_required") {
        return res.status(409).json({ error: "Retry the previous message before sending another." });
      }
      if (result.kind === "not_retryable") {
        return res.status(409).json({
          error: "This request cannot be retried. Send a new message after resolving the reported issue.",
          retryable: false
        });
      }
      if (result.kind === "retry_wait") {
        return res.status(429).json({
          error: "Gemini asked DIMA to wait before retrying this message.",
          retryable: true,
          retryAfterSeconds: result.retryAfterSeconds
        });
      }
      if (result.kind === "complete") {
        return res.json({
          reply: result.reply.content,
          ...(result.reply.image ? { image: result.reply.image } : {})
        });
      }

      const imageSearchModeEnabled = body.imageSearchMode === true;
      const imageQuery = getImageSearchQuery(content, imageSearchModeEnabled);
      if (imageSearchModeEnabled || imageQuery) {
        try {
          const image = imageQuery ? await imageSearch(imageQuery) : null;
          const safeQuery = (imageQuery || content).replace(/[\\*_`]/g, "");
          const interpretedBmwTypo = /\bbwm\b/i.test(content) && /\bBMW\b/.test(imageQuery || "");
          const correctionNote = interpretedBmwTypo
            ? "I interpreted “bwm” as “BMW”. "
            : "";
          const reply = image
            ? `${correctionNote}I found an image for **${safeQuery}**.`
            : `${correctionNote}No relevant images found for **${safeQuery}**. [Search Wikimedia Commons for more images](${createImageSearchLink(imageQuery || safeQuery)}).`;
          const savedReply = await store.addAssistantMessage(
            conversationId,
            messageId,
            reply,
            image ? { image } : {}
          );
          if (!savedReply) return res.status(404).json({ error: "Conversation not found." });
          return res.json({
            reply: savedReply.content,
            ...(savedReply.image ? { image: savedReply.image } : {})
          });
        } catch (error) {
          if (error.code === "DIMA_STORAGE_ERROR") return next(error);
          await store.markFailed(conversationId, messageId, true);
          console.error("Wikimedia Commons image search failed:", error.message);
          return res.status(502).json({
            error: "Image search is temporarily unavailable. Please try again or search Wikimedia Commons directly.",
            retryable: true,
            searchUrl: createImageSearchLink(imageQuery)
          });
        }
      }

      const recentMessages = result.messages
        .filter((message) => message.role === "assistant" || message.status !== "failed")
        .slice(-MAX_CONTEXT_MESSAGES)
        .reverse();
      const contextMessages = [];
      let contextCharacters = 0;
      for (const message of recentMessages) {
        if (
          contextMessages.length &&
          contextCharacters + message.content.length > MAX_CONTEXT_CHARACTERS
        ) {
          break;
        }
        contextMessages.unshift(message);
        contextCharacters += message.content.length;
      }
      const contents = contextMessages
        .map((message) => ({
          role: message.role === "assistant" ? "model" : "user",
          parts: [{ text: message.content }]
        }));
      while (contents.length && contents[0].role === "model") contents.shift();

      const response = await ai.models.generateContent({
        model,
        contents,
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          httpOptions: {
            timeout: MODEL_REQUEST_TIMEOUT_MS,
            retryOptions: { attempts: 1 }
          }
        }
      });
      const reply = typeof response.text === "string" ? response.text.trim() : "";
      if (!reply) {
        await store.markFailed(conversationId, messageId, false);
        return res.status(502).json({
          error: "Gemini returned no text. Try rephrasing your message.",
          retryable: false
        });
      }

      const savedReply = await store.addAssistantMessage(conversationId, messageId, reply);
      if (!savedReply) {
        return res.status(404).json({ error: "Conversation not found." });
      }
      return res.json({ reply: savedReply.content });
    } catch (error) {
      if (error.code === "DIMA_STORAGE_ERROR") return next(error);
      const failure = classifyGeminiError(error);
      if (conversationId && messageId) {
        try {
          await store.markFailed(
            conversationId,
            messageId,
            failure.retryable,
            failure.retryAfterSeconds
          );
        } catch (storeError) {
          console.error("Unable to save failed-message status:", storeError.message);
        }
      }
      console.error(`Gemini request failed (${failure.category}, status ${error.status || "network"}).`);
      return res.status(failure.status).json({
        error: failure.message,
        retryable: failure.retryable,
        ...(failure.retryAfterSeconds ? { retryAfterSeconds: failure.retryAfterSeconds } : {})
      });
    }
  });

  app.use((req, res) => {
    if (req.path.startsWith("/api/")) {
      return res.status(404).json({ error: "Not found." });
    }
    return res.status(404).type("text/plain").send("Not found.");
  });

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.code === "DIMA_STORAGE_ERROR") {
      console.error("DIMA conversation storage failed:", error.message);
      return res.status(500).json({
        error: "DIMA couldn't safely read or save conversation history. The existing data was preserved."
      });
    }
    if (error instanceof SyntaxError && error.status === 400) {
      return res.status(400).json({ error: "Invalid request data. Please try again." });
    }
    if (error.type === "entity.too.large") {
      return res.status(413).json({ error: "That request is too large. Please shorten it and try again." });
    }
    console.error("DIMA request failed:", error.message);
    return res.status(500).json({ error: "DIMA couldn't complete that request. Please try again." });
  });

  return app;
}

async function start() {
  if (!process.env.GEMINI_API_KEY?.trim()) {
    throw new Error("GEMINI_API_KEY is missing from .env");
  }
  const model = getConfiguredModel();
  const store = new ConversationStore(
    path.join(__dirname, "data", "conversations.json")
  );
  await store.initialize();
  await store.recoverPendingMessages();
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const app = createApp({ store, ai, model });
  return app.listen(PORT, HOST, () => {
    console.log(`DIMA is running at http://${HOST}:${PORT}`);
  });
}

if (require.main === module) {
  start().catch((error) => {
    console.error("Unable to start DIMA:", error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  classifyGeminiError,
  createApp,
  createImageSearchLink,
  getConfiguredModel,
  getImageSearchQuery,
  searchCommonsImage,
  start
};
