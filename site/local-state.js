// Synchronous browser local-state bridge for the wasm client (keybindings and other small
// per-origin client settings). localStorage can throw in private/denied contexts, so every call
// is wrapped and degrades to "no stored value" / false.
(function () {
  function storage() {
    try {
      return window.localStorage;
    } catch (e) {
      return null;
    }
  }

  window.benillaLocalState = {
    get(key) {
      try {
        const s = storage();
        if (!s) return null;
        const value = s.getItem(String(key));
        return value === null ? null : String(value);
      } catch (e) {
        return null;
      }
    },
    set(key, value) {
      try {
        const s = storage();
        if (!s) return false;
        s.setItem(String(key), String(value));
        return true;
      } catch (e) {
        return false;
      }
    },
    remove(key) {
      try {
        const s = storage();
        if (!s) return false;
        const k = String(key);
        const had = s.getItem(k) !== null;
        s.removeItem(k);
        return had;
      } catch (e) {
        return false;
      }
    },
  };
})();
