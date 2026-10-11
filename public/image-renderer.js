(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.renderDimaImageResult = factory();
  }
})(globalThis, function () {
  function safeUrl(value, hosts) {
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" || (hosts && !hosts.includes(url.hostname))) {
        return null;
      }
      return url.href;
    } catch {
      return null;
    }
  }

  return function renderDimaImageResult(document, metadata) {
    const imageUrl = safeUrl(metadata?.imageUrl, [
      "thumb.wikimedia.org",
      "upload.wikimedia.org"
    ]);
    if (!imageUrl) return null;

    const sourceUrl = safeUrl(metadata.sourceUrl, ["commons.wikimedia.org"]);
    const licenseUrl = safeUrl(metadata.licenseUrl);
    const figure = document.createElement("figure");
    figure.className = "image-result";
    const image = document.createElement("img");
    image.src = imageUrl;
    image.alt = metadata.title || "Image from Wikimedia Commons";
    image.loading = "lazy";
    if (sourceUrl) {
      const imageLink = document.createElement("a");
      imageLink.href = sourceUrl;
      imageLink.target = "_blank";
      imageLink.rel = "noopener noreferrer";
      imageLink.appendChild(image);
      figure.appendChild(imageLink);
    } else {
      figure.appendChild(image);
    }

    const caption = document.createElement("figcaption");
    const titleText = metadata.title || "Image from Wikimedia Commons";
    if (sourceUrl) {
      const title = document.createElement("a");
      title.className = "image-result-title";
      title.href = sourceUrl;
      title.target = "_blank";
      title.rel = "noopener noreferrer";
      title.textContent = titleText;
      caption.appendChild(title);
    } else {
      const title = document.createElement("span");
      title.className = "image-result-title";
      title.textContent = titleText;
      caption.appendChild(title);
    }

    if (metadata.artist || metadata.license) {
      const credit = document.createElement("span");
      credit.className = "image-result-credit";
      if (metadata.artist) credit.append("By ", document.createTextNode(metadata.artist));
      if (metadata.artist && metadata.license) credit.append(" · ");
      if (metadata.licenseUrl && licenseUrl) {
        const license = document.createElement("a");
        license.href = licenseUrl;
        license.target = "_blank";
        license.rel = "noopener noreferrer";
        license.textContent = metadata.license;
        credit.appendChild(license);
      } else if (metadata.license) {
        credit.append(document.createTextNode(metadata.license));
      }
      caption.appendChild(credit);
    }

    figure.appendChild(caption);
    return figure;
  };
});
