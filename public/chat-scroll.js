(function initPafChatScroll(root) {
  function create(element, { threshold = 80, initiallyFollowing = true } = {}) {
    let followingLatest = Boolean(initiallyFollowing);
    let suspended = false;
    let programmaticTop = null;
    let programmaticUntil = 0;

    function isNearBottom() {
      if (!element) return false;
      return element.scrollHeight - element.scrollTop - element.clientHeight <= threshold;
    }

    function onScroll() {
      if (suspended) return;
      if (programmaticTop !== null) {
        if (Date.now() <= programmaticUntil && element.scrollTop === programmaticTop) return;
        programmaticTop = null;
      }
      followingLatest = isNearBottom();
    }

    function assignScrollTop(value) {
      programmaticTop = value;
      programmaticUntil = Date.now() + 100;
      element.scrollTop = value;
    }

    function isFollowingLatest() {
      return followingLatest;
    }

    function scrollToLatest({ force = false } = {}) {
      if (!element || (!force && !followingLatest)) return false;
      suspended = true;
      assignScrollTop(Math.max(0, element.scrollHeight - element.clientHeight));
      suspended = false;
      followingLatest = true;
      return true;
    }

    function restore({ scrollTop = 0, followLatest } = {}) {
      if (!element) return false;
      suspended = true;
      if (followLatest === true) {
        assignScrollTop(Math.max(0, element.scrollHeight - element.clientHeight));
      } else {
        assignScrollTop(Math.max(0, Number(scrollTop) || 0));
      }
      suspended = false;
      followingLatest = typeof followLatest === 'boolean' ? followLatest : isNearBottom();
      return followingLatest;
    }

    function setFollowingLatest(value) {
      followingLatest = Boolean(value);
      if (followingLatest) scrollToLatest({ force: true });
      return followingLatest;
    }

    if (element?.addEventListener) element.addEventListener('scroll', onScroll, { passive: true });

    return {
      isFollowingLatest,
      scrollToLatest,
      restore,
      setFollowingLatest,
      onReturn: () => scrollToLatest(),
      destroy: () => element?.removeEventListener?.('scroll', onScroll),
    };
  }

  root.PAFChatScroll = { create };
})(globalThis);
