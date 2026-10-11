const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const test = require("node:test");
const renderImageResult = require("../public/image-renderer");

class TestElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
  }

  appendChild(child) {
    this.children.push(child);
    return child;
  }

  append(...children) {
    this.children.push(...children.map((child) => typeof child === "string"
      ? { textContent: child, nodeType: "text" }
      : child));
  }
}

const testDocument = {
  createElement: (tagName) => new TestElement(tagName),
  createTextNode: (text) => ({ textContent: text, nodeType: "text" })
};

function walk(element) {
  return [element, ...(element.children || []).flatMap((child) => {
    if (child.tagName) return walk(child);
    return [child];
  })];
}

test("frontend renderer creates an image element and preserves source attribution and license", async () => {
  const image = {
    title: "BMW car",
    imageUrl: "https://thumb.wikimedia.org/wikipedia/commons/bmw.jpg",
    sourceUrl: "https://commons.wikimedia.org/wiki/File:BMW.jpg",
    license: "CC BY 4.0",
    licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
    artist: "A photographer"
  };

  const figure = renderImageResult(testDocument, image);
  const elements = walk(figure);
  const img = elements.find((element) => element.tagName === "img");
  const links = elements.filter((element) => element.tagName === "a");

  assert.equal(figure.tagName, "figure");
  assert.equal(img.src, image.imageUrl);
  assert.equal(img.alt, image.title);
  assert.ok(links.some((link) => link.href === image.sourceUrl));
  assert.ok(links.some((link) => link.href === image.licenseUrl && link.textContent === image.license));
  assert.ok(elements.some((element) => element.textContent === image.title));
  assert.ok(elements.some((element) =>
    element.nodeType === "text" && element.textContent === "By "
  ));

  const html = await fs.readFile(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.match(html, /<script src="\/image-renderer\.js"><\/script>/);
  assert.match(html, /<script src="\/image-search-mode\.js"><\/script>/);
  assert.match(html, /window\.renderDimaImageResult\(document, message\.image\)/);
  assert.match(html, /setImageSearchMode\(view === "image"\)/);
  assert.match(html, /imageSearchMode: message\.imageSearchMode === true/);
  assert.match(html, /if \(view === "image"\) return setPrompt\(""\)/);
  assert.match(html, /image-search-mode" id="imageSearchModeIndicator"/);
  assert.doesNotMatch(html, /setImageSearchMode\(false\);\s*history\.push\(message\)/);
});

test("image-search mode persists across multiple queries until Chat is selected", () => {
  const createDimaImageSearchMode = require("../public/image-search-mode");
  const input = {};
  const sendButton = {};
  const indicator = {
    hidden: true,
    attributes: {},
    setAttribute(name, value) {
      this.attributes[name] = value;
    }
  };
  const mode = createDimaImageSearchMode({ input, sendButton, indicator });

  mode.set(true);
  const routedQueries = ["car", "dog", "cat"].map(() => mode.isActive());
  assert.deepEqual(routedQueries, [true, true, true]);
  assert.equal(input.placeholder, "Describe the image you want to find...");
  assert.equal(sendButton.title, "Search Wikimedia Commons");
  assert.equal(indicator.hidden, false);
  assert.equal(indicator.attributes["aria-hidden"], "false");

  mode.set(false);
  assert.equal(mode.isActive(), false);
  assert.equal(input.placeholder, "Ask DIMA anything...");
  assert.equal(sendButton.title, "Send message");
  assert.equal(indicator.hidden, true);
  assert.equal(indicator.attributes["aria-hidden"], "true");
});

test("frontend renderer keeps a safe image visible when optional license metadata is absent", () => {
  const figure = renderImageResult(testDocument, {
    title: "A found cat",
    imageUrl: "https://upload.wikimedia.org/wikipedia/commons/cat.jpg",
    sourceUrl: "https://commons.wikimedia.org/wiki/File:Cat.jpg",
    artist: "A photographer"
  });

  assert.ok(walk(figure).some((element) => element.tagName === "img"));
  assert.equal(walk(figure).some((element) =>
    element.nodeType === "text" && element.textContent === "A photographer"
  ), true);
});

test("frontend renderer rejects unsafe image URLs but tolerates invalid optional source links", () => {
  assert.equal(renderImageResult(testDocument, {
    imageUrl: "https://example.com/image.jpg"
  }), null);

  const figure = renderImageResult(testDocument, {
    title: "Image without source",
    imageUrl: "https://thumb.wikimedia.org/wikipedia/commons/image.jpg",
    sourceUrl: "https://example.com/source",
    licenseUrl: "javascript:alert(1)",
    license: "CC BY"
  });

  assert.ok(walk(figure).some((element) => element.tagName === "img"));
  assert.equal(walk(figure).some((element) =>
    element.tagName === "a" && element.href.startsWith("javascript:")
  ), false);
});
