(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory;
  } else {
    root.createDimaImageSearchMode = factory;
  }
})(globalThis, function createDimaImageSearchMode({ input, sendButton, indicator }) {
  let active = false;

  function set(enabled) {
    active = Boolean(enabled);
    input.placeholder = active
      ? "Describe the image you want to find..."
      : "Ask DIMA anything...";
    sendButton.title = active ? "Search Wikimedia Commons" : "Send message";
    indicator.hidden = !active;
    indicator.setAttribute("aria-hidden", String(!active));
  }

  return {
    set,
    isActive: () => active
  };
});
