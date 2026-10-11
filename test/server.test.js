const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
const { ConversationStore } = require("../conversation-store");
const {
  createApp,
  classifyGeminiError,
  getConfiguredModel,
  getImageSearchQuery,
  searchCommonsImage
} = require("../server");

async function startTestServer(
  t,
  generateContent = async () => ({ text: "Test reply" }),
  imageSearch
) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dima-api-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const store = new ConversationStore(path.join(directory, "conversations.json"));
  await store.initialize();
  const app = createApp({
    store,
    ai: { models: { generateContent } },
    ...(imageSearch ? { imageSearch } : {})
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  return {
    store,
    url: `http://127.0.0.1:${server.address().port}`
  };
}

function imageSearchRequest(conversationId, content, retry = false, messageId = randomUUID()) {
  return {
    conversationId,
    messageId,
    content,
    retry
  };
}

async function jsonRequest(url, pathName, options = {}) {
  const response = await fetch(`${url}${pathName}`, {
    ...options,
    headers: {
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...options.headers
    }
  });
  return {
    response,
    data: response.status === 204 ? null : await response.json()
  };
}

test("conversation API supports create, rename, list, fetch, and delete", async (t) => {
  const { url } = await startTestServer(t);
  const created = await jsonRequest(url, "/api/conversations", {
    method: "POST",
    body: "{}"
  });
  const id = created.data.conversation.id;
  assert.equal(created.response.status, 201);

  const renamed = await jsonRequest(url, `/api/conversations/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ title: "Study notes" })
  });
  assert.equal(renamed.data.conversation.title, "Study notes");

  const fetched = await jsonRequest(url, `/api/conversations/${id}`);
  assert.equal(fetched.data.conversation.id, id);
  const list = await jsonRequest(url, "/api/conversations");
  assert.equal(list.data.conversations[0].title, "Study notes");

  const deleted = await jsonRequest(url, `/api/conversations/${id}`, { method: "DELETE" });
  assert.equal(deleted.response.status, 204);
  assert.equal((await jsonRequest(url, `/api/conversations/${id}`)).response.status, 404);
});

test("image requests search Commons, skip Gemini, and persist licensed image details", async (t) => {
  let geminiCalls = 0;
  let searchedQuery;
  const image = {
    title: "Cute orange cat",
    imageUrl: "https://thumb.wikimedia.org/wikipedia/commons/orange-cat.jpg",
    sourceUrl: "https://commons.wikimedia.org/wiki/File:Orange_cat.jpg",
    license: "CC BY-SA 4.0",
    licenseUrl: "https://creativecommons.org/licenses/by-sa/4.0/",
    artist: "A photographer"
  };
  const { url, store } = await startTestServer(
    t,
    async () => {
      geminiCalls += 1;
      return { text: "Unexpected Gemini response" };
    },
    async (query) => {
      searchedQuery = query;
      return image;
    }
  );
  const created = await jsonRequest(url, "/api/conversations", {
    method: "POST",
    body: "{}"
  });
  const request = imageSearchRequest(
    created.data.conversation.id,
    "Find an image of a cute orange cat"
  );
  const result = await jsonRequest(url, "/api/chat", {
    method: "POST",
    body: JSON.stringify(request)
  });
  const saved = await store.get(request.conversationId);

  assert.equal(result.response.status, 200);
  assert.equal(searchedQuery, "cute orange cat");
  assert.equal(geminiCalls, 0);
  assert.deepEqual(result.data.image, image);
  assert.deepEqual(saved.messages[1].image, image);
  assert.equal(saved.messages[0].status, "complete");
  assert.equal((await jsonRequest(
    url,
    `/api/conversations/${request.conversationId}`
  )).data.conversation.messages[1].image.title, "Cute orange cat");
});

test("image-search mode searches raw queries and preserves mode for retries", async (t) => {
  let geminiCalls = 0;
  const searchedQueries = [];
  const image = {
    title: "BMW car",
    imageUrl: "https://thumb.wikimedia.org/wikipedia/commons/bmw-car.jpg",
    sourceUrl: "https://commons.wikimedia.org/wiki/File:BMW_car.jpg",
    license: "CC BY 4.0",
    licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
    artist: "A photographer"
  };
  const { url, store } = await startTestServer(
    t,
    async () => {
      geminiCalls += 1;
      return { text: "Unexpected Gemini response" };
    },
    async (query) => {
      searchedQueries.push(query);
      return image;
    }
  );
  const created = await jsonRequest(url, "/api/conversations", {
    method: "POST",
    body: "{}"
  });
  const request = imageSearchRequest(created.data.conversation.id, "image of bwm car");
  const result = await jsonRequest(url, "/api/chat", {
    method: "POST",
    body: JSON.stringify({ ...request, imageSearchMode: true })
  });
  const saved = await store.get(request.conversationId);

  assert.equal(result.response.status, 200);
  assert.equal(searchedQueries[0], "BMW car");
  assert.deepEqual(result.data.image, image);
  assert.match(result.data.reply, /interpreted “bwm” as “BMW”/);
  assert.equal(saved.messages[0].imageSearchMode, true);
  assert.equal(geminiCalls, 0);

  assert.equal(getImageSearchQuery("car", true), "car");
  assert.equal(getImageSearchQuery("BMW car", true), "BMW car");
  assert.equal(getImageSearchQuery("image of BMW car", true), "BMW car");
  assert.equal(getImageSearchQuery("image of bwm car", true), "BMW car");

  for (const query of ["car", "dog", "cat"]) {
    const searched = await jsonRequest(url, "/api/chat", {
      method: "POST",
      body: JSON.stringify({
        ...imageSearchRequest(
          request.conversationId,
          query,
          false,
          randomUUID()
        ),
        imageSearchMode: true
      })
    });
    assert.equal(searched.response.status, 200);
    assert.deepEqual(searched.data.image, image);
  }
  assert.deepEqual(searchedQueries, ["BMW car", "car", "dog", "cat"]);
  assert.equal(geminiCalls, 0);

  const normalChat = await jsonRequest(url, "/api/chat", {
    method: "POST",
    body: JSON.stringify(imageSearchRequest(
      request.conversationId,
      "car",
      false,
      randomUUID()
    ))
  });
  assert.equal(normalChat.response.status, 200);
  assert.equal(normalChat.data.reply, "Unexpected Gemini response");
  assert.equal(geminiCalls, 1);
});

test("empty Commons results produce a persisted fallback search link", async (t) => {
  const { url, store } = await startTestServer(
    t,
    undefined,
    async () => null
  );
  const created = await jsonRequest(url, "/api/conversations", {
    method: "POST",
    body: "{}"
  });
  const request = imageSearchRequest(created.data.conversation.id, "Show me a photo of aurora");
  const result = await jsonRequest(url, "/api/chat", {
    method: "POST",
    body: JSON.stringify(request)
  });
  const saved = await store.get(request.conversationId);

  assert.equal(result.response.status, 200);
  assert.match(result.data.reply, /no relevant images found/i);
  assert.match(result.data.reply, /commons\.wikimedia\.org/);
  assert.equal(saved.messages[1].image, undefined);
});

test("Commons failures are retryable and don't call Gemini", async (t) => {
  let searches = 0;
  let geminiCalls = 0;
  const image = {
    title: "Aurora",
    imageUrl: "https://upload.wikimedia.org/wikipedia/commons/aurora.jpg",
    sourceUrl: "https://commons.wikimedia.org/wiki/File:Aurora.jpg",
    license: "CC0",
    licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
    artist: "Photographer"
  };
  const { url, store } = await startTestServer(
    t,
    async () => {
      geminiCalls += 1;
      return { text: "Unexpected Gemini response" };
    },
    async () => {
      searches += 1;
      if (searches === 1) throw new Error("Simulated Commons outage");
      return image;
    }
  );
  const created = await jsonRequest(url, "/api/conversations", {
    method: "POST",
    body: "{}"
  });
  const request = imageSearchRequest(created.data.conversation.id, "Find an image of aurora");
  const failed = await jsonRequest(url, "/api/chat", {
    method: "POST",
    body: JSON.stringify(request)
  });
  const retry = await jsonRequest(url, "/api/chat", {
    method: "POST",
    body: JSON.stringify({ ...request, retry: true })
  });
  const saved = await store.get(request.conversationId);

  assert.equal(failed.response.status, 502);
  assert.equal(failed.data.retryable, true);
  assert.match(failed.data.error, /image search is temporarily unavailable/i);
  assert.match(failed.data.searchUrl, /^https:\/\/commons\.wikimedia\.org\//);
  assert.equal(retry.response.status, 200);
  assert.deepEqual(retry.data.image, image);
  assert.equal(saved.messages.filter((message) => message.role === "user").length, 1);
  assert.equal(saved.messages[0].status, "complete");
  assert.equal(geminiCalls, 0);
});

test("Commons API search returns licensed image metadata and skips unusable results", async () => {
  let requestUrl;
  let requestHeaders;
  const result = await searchCommonsImage("red panda", async (url, options) => {
    requestUrl = url;
    requestHeaders = options.headers;
    return new Response(JSON.stringify({
      query: {
        pages: [
          {
            title: "File:unlicensed.jpg",
            imageinfo: [{ thumburl: "https://external.example/image.jpg" }]
          },
          {
            title: "File:Red panda.jpg",
            imageinfo: [{
              thumburl: "https://thumb.wikimedia.org/wikipedia/commons/red-panda.jpg",
              descriptionurl: "https://commons.wikimedia.org/wiki/File:Red_panda.jpg",
              extmetadata: {
                Artist: { value: '<a href="/wiki/User:Example">Jane Doe</a>' },
                LicenseShortName: { value: "CC BY 4.0" },
                LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0/" },
                ImageDescription: { value: "A red panda in its habitat." },
                Categories: { value: "Red pandas|Mammals" }
              }
            }]
          }
        ]
      }
    }), { status: 200 });
  });

  assert.equal(result.title, "Red panda.jpg");
  assert.equal(result.artist, "Jane Doe");
  assert.equal(result.license, "CC BY 4.0");
  assert.equal(requestUrl.searchParams.get("gsrnamespace"), "6");
  assert.equal(requestUrl.searchParams.get("iiurlwidth"), "900");
  assert.equal(requestUrl.searchParams.get("prop"), "imageinfo|categories");
  assert.equal(requestUrl.searchParams.get("cllimit"), "20");
  assert.equal(
    requestUrl.searchParams.get("iiextmetadatafilter"),
    "Artist|AttributionRequired|LicenseShortName|LicenseUrl|ImageDescription|ObjectName|Categories"
  );
  assert.match(requestHeaders["User-Agent"], /DIMA-AI/);
});

test("Commons search skips unrelated results and accepts independently relevant metadata", async () => {
  const createImagePage = (title, description, categories) => ({
    title: `File:${title}.jpg`,
    imageinfo: [{
      thumburl: `https://thumb.wikimedia.org/wikipedia/commons/${encodeURIComponent(title)}.jpg`,
      descriptionurl: `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(title)}.jpg`,
      extmetadata: {
        Artist: { value: "A photographer" },
        LicenseShortName: { value: "CC BY 4.0" },
        LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0/" },
        ImageDescription: { value: description },
        Categories: { value: categories }
      }
    }]
  });

  const car = await searchCommonsImage("car", async () =>
    new Response(JSON.stringify({
      query: {
        pages: [
          createImagePage(
            "Carina Nebula",
            "A nebula in the southern sky.",
            "Carina Nebula|Nebulae"
          ),
          createImagePage(
            "Classic automobile",
            "A classic automobile parked on a street.",
            "Vintage automobiles|Cars"
          )
        ]
      }
    }), { status: 200 })
  );
  assert.equal(car.title, "Classic automobile.jpg");

  const cat = await searchCommonsImage("orange cat", async () =>
    new Response(JSON.stringify({
      query: {
        pages: [
          createImagePage(
            "IMG 2026 0412",
            "An orange domestic cat sitting by a window.",
            "Domestic cats|Orange cats"
          )
        ]
      }
    }), { status: 200 })
  );
  assert.equal(cat.title, "IMG 2026 0412.jpg");
});

test("Commons search rejects results that only match the filename", async () => {
  const result = await searchCommonsImage("BMW car", async () =>
    new Response(JSON.stringify({
      query: {
        pages: [{
          title: "File:BMW car.jpg",
          imageinfo: [{
            thumburl: "https://thumb.wikimedia.org/wikipedia/commons/bmw-car.jpg",
            descriptionurl: "https://commons.wikimedia.org/wiki/File:BMW_car.jpg",
            extmetadata: {
              LicenseShortName: { value: "CC BY 4.0" },
              LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0/" },
              ImageDescription: { value: "A nebula in the Carina constellation." },
              Categories: { value: "Carina Nebula|Space photographs" }
            }
          }]
        }]
      }
    }), { status: 200 })
  );

  assert.equal(result, null);
});

test("Commons API handles no results and provider errors", async () => {
  const empty = await searchCommonsImage("nothing", async () =>
    new Response(JSON.stringify({ query: { pages: [] } }), { status: 200 })
  );
  assert.equal(empty, null);

  await assert.rejects(
    () => searchCommonsImage("red panda", async () =>
      new Response("unavailable", { status: 503 })
    ),
    /HTTP 503/
  );
  await assert.rejects(
    () => searchCommonsImage("red panda", async () =>
      new Response(JSON.stringify({ error: { code: "ratelimited" } }), { status: 200 })
    ),
    /ratelimited/
  );
});

test("only explicit image lookup requests are routed to image search", () => {
  assert.equal(getImageSearchQuery("Please find me an image of red pandas"), "red pandas");
  assert.equal(getImageSearchQuery("Find an image of a cute orange cat"), "cute orange cat");
  assert.equal(getImageSearchQuery("Show me a photo of the northern lights"), "northern lights");
  assert.equal(getImageSearchQuery("Can you find me a nice picture of a blue butterfly?"), "blue butterfly");
  assert.equal(getImageSearchQuery("Search for images showing a city skyline"), "city skyline");
  assert.equal(getImageSearchQuery("Search for an image of a BMW car"), "BMW car");
  assert.equal(getImageSearchQuery("bmw car"), null);
  assert.equal(getImageSearchQuery("Create an image of a cat"), null);
  assert.equal(getImageSearchQuery("Generate a picture of a cat"), null);
  assert.equal(getImageSearchQuery("Make a photo of a cat"), null);
  assert.equal(getImageSearchQuery("Create an image idea of a rainy cafe"), null);
  assert.equal(getImageSearchQuery("Explain how image search works"), null);
});

test("chat stores failed user messages and retries them without duplication", async (t) => {
  let calls = 0;
  const { url, store } = await startTestServer(t, async () => {
    calls += 1;
    if (calls === 1) throw new Error("simulated model failure");
    return { text: "# Answer\n\n- Saved safely" };
  });
  const created = await jsonRequest(url, "/api/conversations", {
    method: "POST",
    body: "{}"
  });
  const conversationId = created.data.conversation.id;
  const messageId = randomUUID();
  const request = {
    conversationId,
    messageId,
    content: "Please answer",
    retry: false
  };

  const failed = await jsonRequest(url, "/api/chat", {
    method: "POST",
    body: JSON.stringify(request)
  });
  assert.equal(failed.response.status, 502);
  assert.equal((await store.get(conversationId)).messages[0].status, "failed");

  const retried = await jsonRequest(url, "/api/chat", {
    method: "POST",
    body: JSON.stringify({ ...request, retry: true })
  });
  assert.equal(retried.response.status, 200);
  assert.equal(retried.data.reply, "# Answer\n\n- Saved safely");
  const conversation = await store.get(conversationId);
  assert.equal(conversation.messages.length, 2);
  assert.deepEqual(conversation.messages.map((message) => message.role), ["user", "assistant"]);
  assert.equal(calls, 2);
});

test("Gemini request uses the configured model, timeout, and no automatic retries", async (t) => {
  let request;
  const { url } = await startTestServer(t, async (params) => {
    request = params;
    return { text: "Test reply" };
  });
  const created = await jsonRequest(url, "/api/conversations", {
    method: "POST",
    body: "{}"
  });

  const response = await jsonRequest(url, "/api/chat", {
    method: "POST",
    body: JSON.stringify({
      conversationId: created.data.conversation.id,
      messageId: randomUUID(),
      content: "Question",
      retry: false
    })
  });
  assert.equal(response.response.status, 200);
  assert.equal(request.model, "gemini-3.5-flash-lite");
  assert.equal(request.config.httpOptions.timeout, 90000);
  assert.equal(request.config.httpOptions.retryOptions.attempts, 1);
  assert.ok(request.config.systemInstruction);
  assert.deepEqual(request.contents.map((item) => item.role), ["user"]);
  assert.equal(getConfiguredModel({}), "gemini-3.5-flash-lite");
  assert.equal(
    getConfiguredModel({ GEMINI_MODEL: "gemini-custom-model" }),
    "gemini-custom-model"
  );
  assert.throws(() => getConfiguredModel({ GEMINI_MODEL: "../secret" }), /model ID/);
});

test("Gemini context is limited by recent messages and total characters", async (t) => {
  let request;
  const { url, store } = await startTestServer(t, async (params) => {
    request = params;
    return { text: "Reply" };
  });
  const created = await jsonRequest(url, "/api/conversations", {
    method: "POST",
    body: "{}"
  });
  const conversationId = created.data.conversation.id;
  for (let index = 0; index < 3; index += 1) {
    const messageId = randomUUID();
    await store.addUserMessage(conversationId, messageId, "u".repeat(12000), false);
    await store.addAssistantMessage(conversationId, messageId, "a".repeat(12000));
  }
  await jsonRequest(url, "/api/chat", {
    method: "POST",
    body: JSON.stringify({
      conversationId,
      messageId: randomUUID(),
      content: "Latest",
      retry: false
    })
  });

  const characters = request.contents.reduce(
    (total, message) => total + message.parts.reduce((sum, part) => sum + part.text.length, 0),
    0
  );
  assert.ok(characters <= 48000);
  assert.ok(request.contents.length <= 40);
  assert.equal(request.contents.at(-1).parts[0].text, "Latest");
});

test("Gemini rate-limit and quota failures are classified without exposing provider details", async (t) => {
  const rateLimit = Object.assign(new Error(JSON.stringify({
    error: {
      code: 429,
      message: "Quota exceeded for requests per minute.",
      status: "RESOURCE_EXHAUSTED",
      details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "7s" }]
    }
  })), { status: 429 });
  const dailyQuota = Object.assign(new Error(JSON.stringify({
    error: {
      code: 429,
      message: "Quota exceeded for requests per day",
      status: "RESOURCE_EXHAUSTED"
    }
  })), { status: 429 });

  assert.deepEqual(classifyGeminiError(rateLimit), {
    status: 429,
    category: "rate_limit",
    retryable: true,
    message: "Gemini temporarily rejected the request due to a request-per-minute limit. Wait before retrying.",
    retryAfterSeconds: 7
  });
  const classifiedDailyQuota = classifyGeminiError(dailyQuota);
  assert.equal(classifiedDailyQuota.retryable, false);
  assert.match(classifiedDailyQuota.message, /daily quota/);
  assert.equal(classifiedDailyQuota.message.includes("Quota exceeded for requests per day"), false);
  assert.equal(classifyGeminiError(Object.assign(new Error("bad credentials"), { status: 401 })).retryable, false);
  assert.equal(classifyGeminiError(Object.assign(new Error("model not found"), { status: 404 })).category, "model");
  assert.match(
    classifyGeminiError(Object.assign(
      new Error("This model is no longer available to new users."),
      { status: 404 }
    )).message,
    /no longer available/
  );
  assert.equal(
    classifyGeminiError(Object.assign(new Error("API_KEY_INVALID"), { status: 400 })).category,
    "authentication"
  );
  assert.equal(
    classifyGeminiError(Object.assign(
      new Error('{"error":{"message":"GenerateRequestsPerDayPerProjectPerModel"}}'),
      { status: 429 }
    )).retryable,
    false
  );
});

test("provider retry instructions are returned and enforced without another generation call", async (t) => {
  let calls = 0;
  const rateLimit = Object.assign(new Error(JSON.stringify({
    error: {
      code: 429,
      message: "Requests per minute limit exceeded.",
      status: "RESOURCE_EXHAUSTED",
      details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "30s" }]
    }
  })), { status: 429 });
  const { url } = await startTestServer(t, async () => {
    calls += 1;
    throw rateLimit;
  });
  const created = await jsonRequest(url, "/api/conversations", {
    method: "POST",
    body: "{}"
  });
  const request = {
    conversationId: created.data.conversation.id,
    messageId: randomUUID(),
    content: "Question",
    retry: false
  };

  const failed = await jsonRequest(url, "/api/chat", {
    method: "POST",
    body: JSON.stringify(request)
  });
  assert.equal(failed.data.retryAfterSeconds, 30);

  const earlyRetry = await jsonRequest(url, "/api/chat", {
    method: "POST",
    body: JSON.stringify({ ...request, retry: true })
  });
  assert.equal(earlyRetry.response.status, 429);
  assert.equal(earlyRetry.data.retryAfterSeconds > 0, true);
  assert.equal(calls, 1);
});

test("daily-quota failures cannot be retried but allow a later new message", async (t) => {
  let calls = 0;
  const quotaError = Object.assign(new Error(JSON.stringify({
    error: {
      code: 429,
      message: "Daily request quota exceeded",
      status: "RESOURCE_EXHAUSTED"
    }
  })), { status: 429 });
  const { url, store } = await startTestServer(t, async () => {
    calls += 1;
    throw quotaError;
  });
  const created = await jsonRequest(url, "/api/conversations", {
    method: "POST",
    body: "{}"
  });
  const conversationId = created.data.conversation.id;
  const messageId = randomUUID();
  const request = { conversationId, messageId, content: "Question", retry: false };

  const failed = await jsonRequest(url, "/api/chat", {
    method: "POST",
    body: JSON.stringify(request)
  });
  assert.equal(failed.response.status, 429);
  assert.equal(failed.data.retryable, false);
  assert.equal((await store.get(conversationId)).messages[0].retryable, false);

  const retry = await jsonRequest(url, "/api/chat", {
    method: "POST",
    body: JSON.stringify({ ...request, retry: true })
  });
  assert.equal(retry.response.status, 409);
  assert.equal(retry.data.retryable, false);
  assert.equal(calls, 1);

  const laterMessage = await jsonRequest(url, "/api/chat", {
    method: "POST",
    body: JSON.stringify({
      conversationId,
      messageId: randomUUID(),
      content: "A new question",
      retry: false
    })
  });
  assert.equal(laterMessage.response.status, 429);
  assert.equal(calls, 2);
  assert.equal((await store.get(conversationId)).messages.length, 2);
});

test("invalid request bodies and private server files are not served", async (t) => {
  const { url } = await startTestServer(t);
  const invalid = await jsonRequest(url, "/api/chat", {
    method: "POST",
    body: JSON.stringify({ messages: [] })
  });
  assert.equal(invalid.response.status, 400);

  for (const privatePath of [
    "/.env",
    "/server.js",
    "/package.json",
    "/node_modules/dompurify/dist/purify.min.js",
    "/data/conversations.json"
  ]) {
    assert.equal((await fetch(`${url}${privatePath}`)).status, 404, privatePath);
  }

  for (const libraryPath of [
    "/vendor/marked.js",
    "/vendor/purify.js",
    "/vendor/highlight.js",
    "/image-renderer.js",
    "/image-search-mode.js"
  ]) {
    const response = await fetch(`${url}${libraryPath}`);
    assert.equal(response.status, 200, libraryPath);
    assert.match(response.headers.get("content-type"), /javascript/);
  }
  const theme = await fetch(`${url}/vendor/highlight-theme.css`);
  assert.equal(theme.status, 200);
  assert.match(theme.headers.get("content-type"), /css/);
});

test("chat endpoint rejects oversized, unknown, and malformed input", async (t) => {
  const { url } = await startTestServer(t);
  const created = await jsonRequest(url, "/api/conversations", {
    method: "POST",
    body: "{}"
  });
  const base = {
    conversationId: created.data.conversation.id,
    messageId: randomUUID(),
    content: "hello",
    retry: false
  };
  const extra = await jsonRequest(url, "/api/chat", {
    method: "POST",
    body: JSON.stringify({ ...base, messages: [] })
  });
  assert.equal(extra.response.status, 400);

  const tooLong = await jsonRequest(url, "/api/chat", {
    method: "POST",
    body: JSON.stringify({ ...base, content: "x".repeat(20001) })
  });
  assert.equal(tooLong.response.status, 400);

  const oversized = await fetch(`${url}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ data: "x".repeat(70000) })
  });
  assert.equal(oversized.status, 413);

  const malformed = await fetch(`${url}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{"
  });
  assert.equal(malformed.status, 400);
});
